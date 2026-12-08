use axum::{
    extract::{Path as AxumPath, Query, State},
    http::{header, HeaderMap, Method, StatusCode},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    routing::{delete, get, patch, post},
    Json, Router,
};
use chrono::Utc;
use hmac::Hmac;
use pbkdf2::pbkdf2;
use rand::Rng;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::Sha256;
use std::{
    collections::HashMap,
    convert::Infallible,
    net::{SocketAddr, UdpSocket},
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::broadcast;
use tokio_stream::{wrappers::BroadcastStream, StreamExt};
use tower_http::cors::{Any, CorsLayer};

const DEFAULT_CATEGORIES: &[&str] = &[
    "Groceries",
    "Dairy & Eggs",
    "Produce",
    "Meat & Frozen",
    "Pantry",
    "Drinks",
    "Snacks",
    "Toiletries",
    "Cleaning",
    "Paper Goods",
    "Medicine",
    "Other",
];

const DEFAULT_LOCATIONS: &[&str] = &[
    "Fridge",
    "Freezer",
    "Pantry",
    "Kitchen",
    "Bathroom",
    "Laundry",
    "Storage",
];

#[derive(Clone)]
pub struct AppState {
    pub db_path: PathBuf,
    pub static_dir: PathBuf,
    pub port: u16,
    pub tx: broadcast::Sender<String>,
    pub db_lock: Arc<Mutex<()>>,
}

#[derive(Clone, Serialize)]
struct UserInfo {
    id: i64,
    username: String,
    display_name: String,
    role: String,
}

fn now_iso() -> String {
    Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string()
}

fn now_ts() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub fn detect_lan_ip() -> String {
    // Prefer real Wi-Fi / Ethernet interface over VPN tunnels (proton0, tun*, wg*)
    #[cfg(target_os = "linux")]
    if let Ok(out) = std::process::Command::new("ip")
        .args(["-4", "-o", "addr", "show", "scope", "global"])
        .output()
    {
        let text = String::from_utf8_lossy(&out.stdout);
        let mut fallback: Option<String> = None;
        for line in text.lines() {
            let parts: Vec<&str> = line.split_whitespace().collect();
            if parts.len() < 4 { continue; }
            let iface = parts[1].to_lowercase();
            let ip = parts[3].split('/').next().unwrap_or("").to_string();
            if ip.is_empty() || ip.starts_with("127.") { continue; }
            if iface.starts_with("proton") || iface.starts_with("tun") || iface.starts_with("wg") || iface.starts_with("docker") || iface.starts_with("podman") || iface.starts_with("tailscale") {
                continue;
            }
            if iface.starts_with("wl") || iface.starts_with("en") || iface.starts_with("eth") {
                return ip;
            }
            if fallback.is_none() {
                fallback = Some(ip);
            }
        }
        if let Some(ip) = fallback {
            return ip;
        }
    }
    if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
        if sock.connect("8.8.8.8:80").is_ok() {
            if let Ok(addr) = sock.local_addr() {
                let ip = addr.ip().to_string();
                if !ip.starts_with("127.") {
                    return ip;
                }
            }
        }
    }
    "127.0.0.1".to_string()
}

fn hash_password(password: &str) -> String {
    let mut salt_bytes = [0u8; 16];
    rand::thread_rng().fill(&mut salt_bytes);
    let salt = hex::encode(salt_bytes);
    let mut dk = [0u8; 32];
    let _ = pbkdf2::<Hmac<Sha256>>(password.as_bytes(), salt.as_bytes(), 200_000, &mut dk);
    format!("pbkdf2$200000${}${}", salt, hex::encode(dk))
}

fn verify_password(password: &str, stored: &str) -> bool {
    let parts: Vec<&str> = stored.splitn(4, '$').collect();
    if parts.len() != 4 || parts[0] != "pbkdf2" {
        return false;
    }
    let iters: u32 = match parts[1].parse() {
        Ok(n) => n,
        Err(_) => return false,
    };
    let mut dk = [0u8; 32];
    let _ = pbkdf2::<Hmac<Sha256>>(password.as_bytes(), parts[2].as_bytes(), iters, &mut dk);
    hex::encode(dk) == parts[3]
}

fn validate_password(password: &str) -> Result<(), (StatusCode, Json<Value>)> {
    if password.len() < 10 {
        return Err(err(StatusCode::UNPROCESSABLE_ENTITY, "Password must be at least 10 characters"));
    }
    if password.len() < 12 {
        let has_letter = password.chars().any(|c| c.is_alphabetic());
        let has_digit = password.chars().any(|c| c.is_ascii_digit());
        if !(has_letter && has_digit) {
            return Err(err(
                StatusCode::UNPROCESSABLE_ENTITY,
                "Use at least 10 characters with a letter and a number, or a 12+ character passphrase",
            ));
        }
    }
    Ok(())
}

fn rand_token() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill(&mut bytes);
    hex::encode(bytes)
}

fn err(code: StatusCode, msg: &str) -> (StatusCode, Json<Value>) {
    (code, Json(json!({ "detail": msg })))
}

fn open_db(path: &PathBuf) -> Result<Connection, (StatusCode, Json<Value>)> {
    let conn = Connection::open(path).map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()))?;
    let _ = conn.execute_batch("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
    Ok(conn)
}

pub fn init_db(path: &PathBuf) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let conn = Connection::open(path).map_err(|e| e.to_string())?;
    conn.execute_batch(
        "
        PRAGMA journal_mode=WAL;
        PRAGMA foreign_keys=ON;

        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL UNIQUE,
            display_name TEXT NOT NULL,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'member',
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS sessions (
            token TEXT PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            expires_at INTEGER NOT NULL,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS invites (
            code TEXT PRIMARY KEY,
            created_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            expires_at INTEGER NOT NULL,
            used_by INTEGER DEFAULT NULL,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS items (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            category TEXT NOT NULL DEFAULT 'Groceries',
            location TEXT NOT NULL DEFAULT 'Pantry',
            quantity INTEGER NOT NULL DEFAULT 0,
            min_quantity INTEGER NOT NULL DEFAULT 1,
            unit TEXT NOT NULL DEFAULT '',
            barcode TEXT DEFAULT NULL,
            manual_list INTEGER NOT NULL DEFAULT 0,
            running_low INTEGER NOT NULL DEFAULT 0,
            need_qty INTEGER NOT NULL DEFAULT 0,
            in_cart INTEGER NOT NULL DEFAULT 0,
            cart_qty INTEGER NOT NULL DEFAULT 0,
            notes TEXT NOT NULL DEFAULT '',
            sort_order INTEGER NOT NULL DEFAULT 0,
            updated_by TEXT NOT NULL DEFAULT '',
            updated_at TEXT NOT NULL,
            created_at TEXT NOT NULL
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_items_barcode
            ON items(barcode) WHERE barcode IS NOT NULL AND barcode != '';

        CREATE TABLE IF NOT EXISTS activity (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL,
            action TEXT NOT NULL,
            detail TEXT NOT NULL,
            created_at TEXT NOT NULL
        );

        INSERT OR IGNORE INTO settings(key, value) VALUES ('household_name', 'My Household');
        ",
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn log_activity(conn: &Connection, username: &str, action: &str, detail: &str) {
    let _ = conn.execute(
        "INSERT INTO activity (username, action, detail, created_at) VALUES (?1, ?2, ?3, ?4)",
        params![username, action, detail, now_iso()],
    );
    let _ = conn.execute(
        "DELETE FROM activity WHERE id NOT IN (SELECT id FROM activity ORDER BY id DESC LIMIT 100)",
        [],
    );
}

fn extract_token(headers: &HeaderMap, query: &HashMap<String, String>) -> Option<String> {
    if let Some(auth) = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()) {
        if let Some(tok) = auth.strip_prefix("Bearer ").or_else(|| auth.strip_prefix("bearer ")) {
            let t = tok.trim();
            if !t.is_empty() {
                return Some(t.to_string());
            }
        }
    }
    if let Some(t) = query.get("token") {
        if !t.trim().is_empty() {
            return Some(t.trim().to_string());
        }
    }
    if let Some(cookie) = headers.get(header::COOKIE).and_then(|v| v.to_str().ok()) {
        for part in cookie.split(';') {
            let kv: Vec<&str> = part.trim().splitn(2, '=').collect();
            if kv.len() == 2 && kv[0] == "pantry_session" {
                return Some(kv[1].to_string());
            }
        }
    }
    None
}

fn auth_user(conn: &Connection, token: Option<String>) -> Result<UserInfo, (StatusCode, Json<Value>)> {
    let tok = token.ok_or_else(|| err(StatusCode::UNAUTHORIZED, "Not signed in"))?;
    let mut stmt = conn
        .prepare(
            "SELECT u.id, u.username, u.display_name, u.role, s.expires_at
             FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?1",
        )
        .map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()))?;
    let row = stmt
        .query_row(params![tok], |r| {
            Ok((
                UserInfo {
                    id: r.get(0)?,
                    username: r.get(1)?,
                    display_name: r.get(2)?,
                    role: r.get(3)?,
                },
                r.get::<_, i64>(4)?,
            ))
        })
        .map_err(|_| err(StatusCode::UNAUTHORIZED, "Session expired"))?;
    if row.1 < now_ts() {
        return Err(err(StatusCode::UNAUTHORIZED, "Session expired"));
    }
    Ok(row.0)
}

fn serialize_item(row: &rusqlite::Row) -> rusqlite::Result<Value> {
    let id: i64 = row.get("id")?;
    let name: String = row.get("name")?;
    let category: String = row.get("category")?;
    let location: String = row.get("location")?;
    let qty: i64 = row.get("quantity")?;
    let min_q: i64 = row.get("min_quantity")?;
    let unit: String = row.get("unit")?;
    let barcode: Option<String> = row.get("barcode")?;
    let manual: bool = row.get::<_, i64>("manual_list")? != 0;
    let running_low: bool = row.get::<_, i64>("running_low")? != 0;
    let custom_need: i64 = row.get("need_qty")?;
    let in_cart: bool = row.get::<_, i64>("in_cart")? != 0;
    let cart_qty: i64 = row.get("cart_qty")?;
    let notes: String = row.get("notes")?;
    let sort_order: i64 = row.get("sort_order")?;
    let updated_by: String = row.get("updated_by")?;
    let updated_at: String = row.get("updated_at")?;
    let created_at: String = row.get("created_at")?;

    let shortage = (min_q - qty).max(0);
    let is_out = qty == 0 && (min_q > 0 || manual);
    let is_running_low = qty > 0 && (running_low || shortage > 0);
    let on_list = is_out || is_running_low || manual;
    let default_needed = if shortage > 0 {
        shortage
    } else if running_low || manual {
        1
    } else {
        0
    };
    let needed = if on_list && custom_need > 0 {
        custom_need
    } else {
        default_needed
    };

    Ok(json!({
        "id": id,
        "name": name,
        "category": category,
        "location": location,
        "quantity": qty,
        "min_quantity": min_q,
        "unit": unit,
        "barcode": barcode.unwrap_or_default(),
        "manual_list": manual,
        "running_low": running_low,
        "need_qty": custom_need,
        "in_cart": in_cart,
        "cart_qty": cart_qty,
        "notes": notes,
        "sort_order": sort_order,
        "on_list": on_list,
        "is_out": is_out,
        "low_stock": is_running_low,
        "needed": needed,
        "updated_by": updated_by,
        "updated_at": updated_at,
        "created_at": created_at,
    }))
}

fn broadcast(state: &AppState, event: &str) {
    let msg = json!({ "event": event, "data": {}, "ts": now_iso() }).to_string();
    let _ = state.tx.send(msg);
}

// ---------- Handlers ----------

async fn health() -> Json<Value> {
    Json(json!({ "status": "ok" }))
}

async fn host_info(State(st): State<AppState>) -> Json<Value> {
    let ip = detect_lan_ip();
    Json(json!({
        "lan_ip": ip,
        "port": st.port,
        "lan_url": format!("http://{}:{}", ip, st.port),
    }))
}

async fn auth_status(
    State(st): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _g = st.db_lock.lock().unwrap();
    let conn = open_db(&st.db_path)?;
    let user_count: i64 = conn
        .query_row("SELECT COUNT(1) FROM users", [], |r| r.get(0))
        .unwrap_or(0);
    let hh: String = conn
        .query_row("SELECT value FROM settings WHERE key='household_name'", [], |r| r.get(0))
        .unwrap_or_else(|_| "My Household".to_string());
    let tok = extract_token(&headers, &q);
    let user = auth_user(&conn, tok).ok();
    let ip = detect_lan_ip();
    Ok(Json(json!({
        "initialized": user_count > 0,
        "household_name": hh,
        "user": user,
        "categories": DEFAULT_CATEGORIES,
        "locations": DEFAULT_LOCATIONS,
        "lan_url": format!("http://{}:{}", ip, st.port),
    })))
}

#[derive(Deserialize)]
struct SetupReq {
    #[serde(default)]
    household_name: String,
    username: String,
    #[serde(default)]
    display_name: String,
    password: String,
}

async fn auth_setup(
    State(st): State<AppState>,
    Json(body): Json<SetupReq>,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    validate_password(&body.password)?;
    let uname = body.username.trim().to_lowercase();
    if uname.len() < 2 || !uname.chars().all(|c| c.is_alphanumeric() || c == '-' || c == '_') {
        return Err(err(StatusCode::UNPROCESSABLE_ENTITY, "Username must be letters, numbers, - or _"));
    }
    let dname = if body.display_name.trim().is_empty() {
        uname.clone()
    } else {
        body.display_name.trim().to_string()
    };
    let hh = if body.household_name.trim().is_empty() {
        "My Household".to_string()
    } else {
        body.household_name.trim().to_string()
    };

    let _g = st.db_lock.lock().unwrap();
    let conn = open_db(&st.db_path)?;
    let count: i64 = conn.query_row("SELECT COUNT(1) FROM users", [], |r| r.get(0)).unwrap_or(0);
    if count > 0 {
        return Err(err(StatusCode::FORBIDDEN, "Household is already set up"));
    }
    let _ = conn.execute(
        "INSERT OR REPLACE INTO settings(key, value) VALUES ('household_name', ?1)",
        params![hh],
    );
    conn.execute(
        "INSERT INTO users(username, display_name, password_hash, role, created_at) VALUES (?1, ?2, ?3, 'admin', ?4)",
        params![uname, dname, hash_password(&body.password), now_iso()],
    )
    .map_err(|e| err(StatusCode::CONFLICT, &e.to_string()))?;
    let uid = conn.last_insert_rowid();
    let token = rand_token();
    let exp = now_ts() + 60 * 60 * 24 * 90;
    let _ = conn.execute(
        "INSERT INTO sessions(token, user_id, expires_at, created_at) VALUES (?1, ?2, ?3, ?4)",
        params![token, uid, exp, now_iso()],
    );
    log_activity(&conn, &uname, "setup", &format!("Created household {}", hh));
    Ok((
        StatusCode::CREATED,
        Json(json!({
            "user": { "id": uid, "username": uname, "display_name": dname, "role": "admin" },
            "token": token
        })),
    ))
}

#[derive(Deserialize)]
struct LoginReq {
    username: String,
    password: String,
}

async fn auth_login(
    State(st): State<AppState>,
    Json(body): Json<LoginReq>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let uname = body.username.trim().to_lowercase();
    let _g = st.db_lock.lock().unwrap();
    let conn = open_db(&st.db_path)?;
    let row: Result<(i64, String, String, String, String), _> = conn.query_row(
        "SELECT id, username, display_name, password_hash, role FROM users WHERE username = ?1",
        params![uname],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
    );
    let (uid, username, display_name, hash, role) =
        row.map_err(|_| err(StatusCode::UNAUTHORIZED, "Wrong username or password"))?;
    if !verify_password(&body.password, &hash) {
        return Err(err(StatusCode::UNAUTHORIZED, "Wrong username or password"));
    }
    let token = rand_token();
    let exp = now_ts() + 60 * 60 * 24 * 90;
    let _ = conn.execute(
        "INSERT INTO sessions(token, user_id, expires_at, created_at) VALUES (?1, ?2, ?3, ?4)",
        params![token, uid, exp, now_iso()],
    );
    Ok(Json(json!({
        "user": { "id": uid, "username": username, "display_name": display_name, "role": role },
        "token": token
    })))
}

async fn auth_logout(
    State(st): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Json<Value> {
    if let Some(tok) = extract_token(&headers, &q) {
        let _g = st.db_lock.lock().unwrap();
        if let Ok(conn) = open_db(&st.db_path) {
            let _ = conn.execute("DELETE FROM sessions WHERE token = ?1", params![tok]);
        }
    }
    Json(json!({ "ok": true }))
}

#[derive(Deserialize)]
struct JoinReq {
    invite_code: String,
    username: String,
    #[serde(default)]
    display_name: String,
    password: String,
}

async fn auth_join(
    State(st): State<AppState>,
    Json(body): Json<JoinReq>,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    validate_password(&body.password)?;
    let code = body.invite_code.trim().to_uppercase();
    let uname = body.username.trim().to_lowercase();
    let dname = if body.display_name.trim().is_empty() {
        uname.clone()
    } else {
        body.display_name.trim().to_string()
    };

    let _g = st.db_lock.lock().unwrap();
    let conn = open_db(&st.db_path)?;
    let inv: Result<(i64, Option<i64>), _> = conn.query_row(
        "SELECT expires_at, used_by FROM invites WHERE code = ?1",
        params![code],
        |r| Ok((r.get(0)?, r.get(1)?)),
    );
    let (exp_at, used_by) = inv.map_err(|_| err(StatusCode::BAD_REQUEST, "Invite code is invalid or expired"))?;
    if used_by.is_some() || exp_at < now_ts() {
        return Err(err(StatusCode::BAD_REQUEST, "Invite code is invalid or expired"));
    }
    conn.execute(
        "INSERT INTO users(username, display_name, password_hash, role, created_at) VALUES (?1, ?2, ?3, 'member', ?4)",
        params![uname, dname, hash_password(&body.password), now_iso()],
    )
    .map_err(|_| err(StatusCode::CONFLICT, "Username already taken"))?;
    let uid = conn.last_insert_rowid();
    let _ = conn.execute("DELETE FROM invites WHERE code = ?1", params![code]);
    let token = rand_token();
    let exp = now_ts() + 60 * 60 * 24 * 90;
    let _ = conn.execute(
        "INSERT INTO sessions(token, user_id, expires_at, created_at) VALUES (?1, ?2, ?3, ?4)",
        params![token, uid, exp, now_iso()],
    );
    log_activity(&conn, &uname, "join", &format!("{} joined the household", dname));
    broadcast(&st, "member_updated");
    Ok((
        StatusCode::CREATED,
        Json(json!({
            "user": { "id": uid, "username": uname, "display_name": dname, "role": "member" },
            "token": token
        })),
    ))
}

async fn list_members(
    State(st): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _g = st.db_lock.lock().unwrap();
    let conn = open_db(&st.db_path)?;
    let user = auth_user(&conn, extract_token(&headers, &q))?;
    let mut stmt = conn
        .prepare("SELECT id, username, display_name, role, created_at FROM users ORDER BY id ASC")
        .map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()))?;
    let members: Vec<Value> = stmt
        .query_map([], |r| {
            Ok(json!({
                "id": r.get::<_, i64>(0)?,
                "username": r.get::<_, String>(1)?,
                "display_name": r.get::<_, String>(2)?,
                "role": r.get::<_, String>(3)?,
                "created_at": r.get::<_, String>(4)?,
            }))
        })
        .unwrap()
        .filter_map(Result::ok)
        .collect();

    let mut invites = Vec::new();
    if user.role == "admin" {
        if let Ok(mut istmt) = conn.prepare(
            "SELECT code, expires_at, created_at FROM invites WHERE used_by IS NULL AND expires_at > ?1 ORDER BY created_at DESC",
        ) {
            invites = istmt
                .query_map(params![now_ts()], |r| {
                    Ok(json!({
                        "code": r.get::<_, String>(0)?,
                        "expires_at": r.get::<_, i64>(1)?,
                        "created_at": r.get::<_, String>(2)?,
                    }))
                })
                .unwrap()
                .filter_map(Result::ok)
                .collect();
        }
    }
    Ok(Json(json!({ "members": members, "invites": invites })))
}

#[derive(Deserialize)]
struct CreateMemberReq {
    username: String,
    #[serde(default)]
    display_name: String,
    password: String,
    #[serde(default)]
    role: String,
}

async fn create_member(
    State(st): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
    Json(body): Json<CreateMemberReq>,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    validate_password(&body.password)?;
    let _g = st.db_lock.lock().unwrap();
    let conn = open_db(&st.db_path)?;
    let admin = auth_user(&conn, extract_token(&headers, &q))?;
    if admin.role != "admin" {
        return Err(err(StatusCode::FORBIDDEN, "Admin access required"));
    }
    let uname = body.username.trim().to_lowercase();
    let dname = if body.display_name.trim().is_empty() {
        uname.clone()
    } else {
        body.display_name.trim().to_string()
    };
    let role = if body.role == "admin" { "admin" } else { "member" };
    conn.execute(
        "INSERT INTO users(username, display_name, password_hash, role, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![uname, dname, hash_password(&body.password), role, now_iso()],
    )
    .map_err(|_| err(StatusCode::CONFLICT, "Username already exists"))?;
    let uid = conn.last_insert_rowid();
    log_activity(&conn, &admin.username, "member_add", &format!("Added {} ({})", dname, role));
    broadcast(&st, "member_updated");
    Ok((
        StatusCode::CREATED,
        Json(json!({ "member": { "id": uid, "username": uname, "display_name": dname, "role": role } })),
    ))
}

async fn delete_member(
    State(st): State<AppState>,
    AxumPath(member_id): AxumPath<i64>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _g = st.db_lock.lock().unwrap();
    let conn = open_db(&st.db_path)?;
    let admin = auth_user(&conn, extract_token(&headers, &q))?;
    if admin.role != "admin" {
        return Err(err(StatusCode::FORBIDDEN, "Admin access required"));
    }
    if member_id == admin.id {
        return Err(err(StatusCode::BAD_REQUEST, "Cannot remove yourself"));
    }
    let _ = conn.execute("DELETE FROM sessions WHERE user_id = ?1", params![member_id]);
    let _ = conn.execute("DELETE FROM users WHERE id = ?1", params![member_id]);
    broadcast(&st, "member_updated");
    Ok(Json(json!({ "deleted": true })))
}

async fn create_invite(
    State(st): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    let _g = st.db_lock.lock().unwrap();
    let conn = open_db(&st.db_path)?;
    let admin = auth_user(&conn, extract_token(&headers, &q))?;
    if admin.role != "admin" {
        return Err(err(StatusCode::FORBIDDEN, "Admin access required"));
    }
    let alphabet = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let mut rng = rand::thread_rng();
    let suffix: String = (0..6).map(|_| alphabet[rng.gen_range(0..alphabet.len())] as char).collect();
    let code = format!("JOIN-{}", suffix);
    let exp = now_ts() + 60 * 60 * 24 * 7;
    let _ = conn.execute(
        "INSERT INTO invites(code, created_by, expires_at, created_at) VALUES (?1, ?2, ?3, ?4)",
        params![code, admin.id, exp, now_iso()],
    );
    Ok((StatusCode::CREATED, Json(json!({ "code": code, "expires_at": exp }))))
}

async fn delete_invite(
    State(st): State<AppState>,
    AxumPath(code): AxumPath<String>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _g = st.db_lock.lock().unwrap();
    let conn = open_db(&st.db_path)?;
    let admin = auth_user(&conn, extract_token(&headers, &q))?;
    if admin.role != "admin" {
        return Err(err(StatusCode::FORBIDDEN, "Admin access required"));
    }
    let _ = conn.execute("DELETE FROM invites WHERE code = ?1", params![code.to_uppercase()]);
    broadcast(&st, "member_updated");
    Ok(Json(json!({ "deleted": true })))
}

async fn reset_server(
    State(st): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _g = st.db_lock.lock().unwrap();
    let conn = open_db(&st.db_path)?;
    let admin = auth_user(&conn, extract_token(&headers, &q))?;
    if admin.role != "admin" {
        return Err(err(StatusCode::FORBIDDEN, "Admin access required"));
    }
    let _ = conn.execute_batch(
        "DELETE FROM items; DELETE FROM invites; DELETE FROM sessions; DELETE FROM activity; DELETE FROM users; INSERT OR REPLACE INTO settings(key, value) VALUES ('household_name', 'My Household');"
    );
    Ok(Json(json!({ "reset": true })))
}

async fn list_items(
    State(st): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _g = st.db_lock.lock().unwrap();
    let conn = open_db(&st.db_path)?;
    let _user = auth_user(&conn, extract_token(&headers, &q))?;
    let mut stmt = conn
        .prepare("SELECT * FROM items ORDER BY sort_order ASC, LOWER(name) ASC")
        .map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()))?;
    let items: Vec<Value> = stmt.query_map([], serialize_item).unwrap().filter_map(Result::ok).collect();
    let mut astmt = conn
        .prepare("SELECT id, username, action, detail, created_at FROM activity ORDER BY id DESC LIMIT 25")
        .map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()))?;
    let activity: Vec<Value> = astmt
        .query_map([], |r| {
            Ok(json!({
                "id": r.get::<_, i64>(0)?,
                "username": r.get::<_, String>(1)?,
                "action": r.get::<_, String>(2)?,
                "detail": r.get::<_, String>(3)?,
                "created_at": r.get::<_, String>(4)?,
            }))
        })
        .unwrap()
        .filter_map(Result::ok)
        .collect();
    Ok(Json(json!({ "items": items, "activity": activity })))
}

#[derive(Deserialize)]
struct ReorderReq {
    ids: Vec<i64>,
}

async fn reorder_items(
    State(st): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
    Json(body): Json<ReorderReq>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _g = st.db_lock.lock().unwrap();
    let conn = open_db(&st.db_path)?;
    let _user = auth_user(&conn, extract_token(&headers, &q))?;
    for (idx, id) in body.ids.iter().enumerate() {
        let _ = conn.execute("UPDATE items SET sort_order = ?1 WHERE id = ?2", params![idx as i64, id]);
    }
    broadcast(&st, "items_updated");
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct ItemCreateReq {
    name: String,
    #[serde(default)]
    category: String,
    #[serde(default)]
    location: String,
    #[serde(default = "one_i64")]
    quantity: i64,
    #[serde(default = "one_i64")]
    min_quantity: i64,
    #[serde(default)]
    unit: String,
    #[serde(default)]
    barcode: String,
    #[serde(default)]
    manual_list: bool,
    #[serde(default)]
    notes: String,
}
fn one_i64() -> i64 { 1 }

async fn create_item(
    State(st): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
    Json(body): Json<ItemCreateReq>,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    let _g = st.db_lock.lock().unwrap();
    let conn = open_db(&st.db_path)?;
    let user = auth_user(&conn, extract_token(&headers, &q))?;
    let name = body.name.trim().to_string();
    let cat = if body.category.trim().is_empty() { "Groceries" } else { body.category.trim() };
    let loc = if body.location.trim().is_empty() { "Pantry" } else { body.location.trim() };
    let bc: Option<String> = {
        let b = body.barcode.trim();
        if b.is_empty() { None } else { Some(b.to_string()) }
    };
    let ts = now_iso();
    conn.execute(
        "INSERT INTO items (name, category, location, quantity, min_quantity, unit, barcode, manual_list, in_cart, cart_qty, notes, updated_by, updated_at, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0, 0, ?9, ?10, ?11, ?11)",
        params![name, cat, loc, body.quantity.max(0), body.min_quantity.max(0), body.unit.trim(), bc, if body.manual_list { 1 } else { 0 }, body.notes.trim(), user.username, ts],
    )
    .map_err(|_| err(StatusCode::CONFLICT, "That barcode is already assigned to another item"))?;
    let id = conn.last_insert_rowid();
    let item = conn.query_row("SELECT * FROM items WHERE id = ?1", params![id], serialize_item).unwrap();
    log_activity(&conn, &user.username, "add_item", &format!("Added {} (qty {})", name, body.quantity));
    broadcast(&st, "items_updated");
    Ok((StatusCode::CREATED, Json(json!({ "item": item }))))
}

async fn update_item(
    State(st): State<AppState>,
    AxumPath(item_id): AxumPath<i64>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _g = st.db_lock.lock().unwrap();
    let conn = open_db(&st.db_path)?;
    let user = auth_user(&conn, extract_token(&headers, &q))?;
    let cur = conn
        .query_row("SELECT * FROM items WHERE id = ?1", params![item_id], serialize_item)
        .map_err(|_| err(StatusCode::NOT_FOUND, "Item not found"))?;
    let obj = body.as_object().ok_or_else(|| err(StatusCode::BAD_REQUEST, "Invalid JSON"))?;

    let name = obj.get("name").and_then(|v| v.as_str()).map(|s| s.trim().to_string()).unwrap_or_else(|| cur["name"].as_str().unwrap_or("").to_string());
    let category = obj.get("category").and_then(|v| v.as_str()).map(|s| s.trim().to_string()).unwrap_or_else(|| cur["category"].as_str().unwrap_or("Groceries").to_string());
    let quantity = obj.get("quantity").and_then(|v| v.as_i64()).unwrap_or_else(|| cur["quantity"].as_i64().unwrap_or(0)).max(0);
    let min_quantity = obj.get("min_quantity").and_then(|v| v.as_i64()).unwrap_or_else(|| cur["min_quantity"].as_i64().unwrap_or(1)).max(0);
    let unit = obj.get("unit").and_then(|v| v.as_str()).map(|s| s.trim().to_string()).unwrap_or_else(|| cur["unit"].as_str().unwrap_or("").to_string());
    let barcode_str = obj.get("barcode").and_then(|v| v.as_str()).map(|s| s.trim().to_string()).unwrap_or_else(|| cur["barcode"].as_str().unwrap_or("").to_string());
    let barcode: Option<String> = if barcode_str.is_empty() { None } else { Some(barcode_str) };
    let manual_list = obj.get("manual_list").and_then(|v| v.as_bool()).unwrap_or_else(|| cur["manual_list"].as_bool().unwrap_or(false));
    let running_low = obj.get("running_low").and_then(|v| v.as_bool()).unwrap_or_else(|| cur["running_low"].as_bool().unwrap_or(false));
    let need_qty = obj.get("need_qty").and_then(|v| v.as_i64()).unwrap_or_else(|| cur["need_qty"].as_i64().unwrap_or(0)).max(0);
    let in_cart = obj.get("in_cart").and_then(|v| v.as_bool()).unwrap_or_else(|| cur["in_cart"].as_bool().unwrap_or(false));
    let cart_qty = if let Some(cq) = obj.get("cart_qty").and_then(|v| v.as_i64()) {
        cq.max(0)
    } else if obj.get("in_cart").and_then(|v| v.as_bool()) == Some(true) {
        cur["needed"].as_i64().unwrap_or(1).max(1)
    } else if obj.get("in_cart").and_then(|v| v.as_bool()) == Some(false) {
        0
    } else {
        cur["cart_qty"].as_i64().unwrap_or(0)
    };
    let notes = obj.get("notes").and_then(|v| v.as_str()).map(|s| s.trim().to_string()).unwrap_or_else(|| cur["notes"].as_str().unwrap_or("").to_string());

    conn.execute(
        "UPDATE items SET name=?1, category=?2, quantity=?3, min_quantity=?4, unit=?5, barcode=?6, manual_list=?7, running_low=?8, need_qty=?9, in_cart=?10, cart_qty=?11, notes=?12, updated_by=?13, updated_at=?14 WHERE id=?15",
        params![name, category, quantity, min_quantity, unit, barcode, if manual_list { 1 } else { 0 }, if running_low { 1 } else { 0 }, need_qty, if in_cart { 1 } else { 0 }, cart_qty, notes, user.username, now_iso(), item_id],
    )
    .map_err(|_| err(StatusCode::CONFLICT, "Barcode already assigned to another item"))?;

    let updated = conn.query_row("SELECT * FROM items WHERE id = ?1", params![item_id], serialize_item).unwrap();
    broadcast(&st, "items_updated");
    Ok(Json(json!({ "item": updated })))
}

#[derive(Deserialize)]
struct AdjustReq {
    delta: i64,
}

async fn adjust_item(
    State(st): State<AppState>,
    AxumPath(item_id): AxumPath<i64>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
    Json(body): Json<AdjustReq>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _g = st.db_lock.lock().unwrap();
    let conn = open_db(&st.db_path)?;
    let user = auth_user(&conn, extract_token(&headers, &q))?;
    let cur = conn
        .query_row("SELECT * FROM items WHERE id = ?1", params![item_id], serialize_item)
        .map_err(|_| err(StatusCode::NOT_FOUND, "Item not found"))?;
    let new_qty = (cur["quantity"].as_i64().unwrap_or(0) + body.delta).max(0);
    let min_q = cur["min_quantity"].as_i64().unwrap_or(1);
    let manual = if body.delta > 0 && new_qty >= min_q { false } else { cur["manual_list"].as_bool().unwrap_or(false) };
    let r_low = if body.delta > 0 || new_qty == 0 { false } else { cur["running_low"].as_bool().unwrap_or(false) };
    let need_q = if body.delta > 0 { 0 } else { cur["need_qty"].as_i64().unwrap_or(0) };
    let _ = conn.execute(
        "UPDATE items SET quantity=?1, manual_list=?2, running_low=?3, need_qty=?4, updated_by=?5, updated_at=?6 WHERE id=?7",
        params![new_qty, if manual { 1 } else { 0 }, if r_low { 1 } else { 0 }, need_q, user.username, now_iso(), item_id],
    );
    let updated = conn.query_row("SELECT * FROM items WHERE id = ?1", params![item_id], serialize_item).unwrap();
    broadcast(&st, "items_updated");
    Ok(Json(json!({ "item": updated })))
}

async fn mark_out(
    State(st): State<AppState>,
    AxumPath(item_id): AxumPath<i64>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _g = st.db_lock.lock().unwrap();
    let conn = open_db(&st.db_path)?;
    let user = auth_user(&conn, extract_token(&headers, &q))?;
    let cur = conn
        .query_row("SELECT * FROM items WHERE id = ?1", params![item_id], serialize_item)
        .map_err(|_| err(StatusCode::NOT_FOUND, "Item not found"))?;
    let min_q = cur["min_quantity"].as_i64().unwrap_or(1).max(1);
    let _ = conn.execute(
        "UPDATE items SET quantity=0, min_quantity=?1, running_low=0, updated_by=?2, updated_at=?3 WHERE id=?4",
        params![min_q, user.username, now_iso(), item_id],
    );
    let updated = conn.query_row("SELECT * FROM items WHERE id = ?1", params![item_id], serialize_item).unwrap();
    broadcast(&st, "items_updated");
    Ok(Json(json!({ "item": updated })))
}

async fn toggle_low(
    State(st): State<AppState>,
    AxumPath(item_id): AxumPath<i64>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _g = st.db_lock.lock().unwrap();
    let conn = open_db(&st.db_path)?;
    let user = auth_user(&conn, extract_token(&headers, &q))?;
    let cur = conn
        .query_row("SELECT * FROM items WHERE id = ?1", params![item_id], serialize_item)
        .map_err(|_| err(StatusCode::NOT_FOUND, "Item not found"))?;
    let next_low = if cur["running_low"].as_bool().unwrap_or(false) { 0 } else { 1 };
    let _ = conn.execute(
        "UPDATE items SET running_low=?1, updated_by=?2, updated_at=?3 WHERE id=?4",
        params![next_low, user.username, now_iso(), item_id],
    );
    let updated = conn.query_row("SELECT * FROM items WHERE id = ?1", params![item_id], serialize_item).unwrap();
    broadcast(&st, "items_updated");
    Ok(Json(json!({ "item": updated })))
}

async fn delete_item(
    State(st): State<AppState>,
    AxumPath(item_id): AxumPath<i64>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _g = st.db_lock.lock().unwrap();
    let conn = open_db(&st.db_path)?;
    let _user = auth_user(&conn, extract_token(&headers, &q))?;
    let _ = conn.execute("DELETE FROM items WHERE id = ?1", params![item_id]);
    broadcast(&st, "items_updated");
    Ok(Json(json!({ "deleted": true })))
}

async fn shopping_checkout(
    State(st): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _g = st.db_lock.lock().unwrap();
    let conn = open_db(&st.db_path)?;
    let user = auth_user(&conn, extract_token(&headers, &q))?;
    let mut stmt = conn.prepare("SELECT * FROM items WHERE in_cart = 1").unwrap();
    let rows: Vec<Value> = stmt.query_map([], serialize_item).unwrap().filter_map(Result::ok).collect();
    let ts = now_iso();
    for r in &rows {
        let id = r["id"].as_i64().unwrap_or(0);
        let add = r["cart_qty"].as_i64().unwrap_or(1).max(1);
        let new_qty = r["quantity"].as_i64().unwrap_or(0) + add;
        let _ = conn.execute(
            "UPDATE items SET quantity=?1, manual_list=0, running_low=0, need_qty=0, in_cart=0, cart_qty=0, updated_by=?2, updated_at=?3 WHERE id=?4",
            params![new_qty, user.username, ts, id],
        );
    }
    broadcast(&st, "items_updated");
    Ok(Json(json!({ "restocked_count": rows.len() })))
}

#[derive(Deserialize)]
struct BarcodeReq {
    barcode: String,
    #[serde(default)]
    mode: String,
}

async fn barcode_scan(
    State(st): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
    Json(body): Json<BarcodeReq>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _g = st.db_lock.lock().unwrap();
    let conn = open_db(&st.db_path)?;
    let user = auth_user(&conn, extract_token(&headers, &q))?;
    let code = body.barcode.trim().to_string();
    let found = conn.query_row("SELECT * FROM items WHERE barcode = ?1", params![code], serialize_item);
    let cur = match found {
        Ok(it) => it,
        Err(_) => return Ok(Json(json!({ "found": false, "barcode": code }))),
    };
    let id = cur["id"].as_i64().unwrap_or(0);
    let name = cur["name"].as_str().unwrap_or("Item").to_string();
    let qty = cur["quantity"].as_i64().unwrap_or(0);
    let mode = match body.mode.as_str() {
        "restock" => "restock",
        "consume" => "consume",
        _ => "cart",
    };
    let msg = if mode == "consume" {
        let nq = (qty - 1).max(0);
        let _ = conn.execute("UPDATE items SET quantity=?1, updated_by=?2, updated_at=?3 WHERE id=?4", params![nq, user.username, now_iso(), id]);
        format!("Used 1 {} ({} left)", name, nq)
    } else if mode == "restock" {
        let nq = qty + 1;
        let _ = conn.execute("UPDATE items SET quantity=?1, manual_list=0, running_low=0, need_qty=0, in_cart=0, cart_qty=0, updated_by=?2, updated_at=?3 WHERE id=?4", params![nq, user.username, now_iso(), id]);
        format!("Restocked +1 {} ({} in stock)", name, nq)
    } else {
        let next_cart = if cur["in_cart"].as_bool().unwrap_or(false) {
            cur["cart_qty"].as_i64().unwrap_or(0) + 1
        } else {
            cur["needed"].as_i64().unwrap_or(1).max(1)
        };
        let _ = conn.execute("UPDATE items SET in_cart=1, cart_qty=?1, updated_by=?2, updated_at=?3 WHERE id=?4", params![next_cart, user.username, now_iso(), id]);
        format!("Put {} in cart (x{})", name, next_cart)
    };
    let updated = conn.query_row("SELECT * FROM items WHERE id = ?1", params![id], serialize_item).unwrap();
    broadcast(&st, "items_updated");
    Ok(Json(json!({ "found": true, "mode": mode, "message": msg, "item": updated })))
}

#[derive(Deserialize)]
struct ReceiptEntry {
    name: String,
    #[serde(default = "one_i64")]
    quantity: i64,
    matched_item_id: Option<i64>,
    #[serde(default)]
    barcode: String,
}
#[derive(Deserialize)]
struct ReceiptCommitReq {
    entries: Vec<ReceiptEntry>,
}

async fn receipt_commit(
    State(st): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
    Json(body): Json<ReceiptCommitReq>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _g = st.db_lock.lock().unwrap();
    let conn = open_db(&st.db_path)?;
    let user = auth_user(&conn, extract_token(&headers, &q))?;
    let ts = now_iso();
    let mut applied = 0;
    for entry in &body.entries {
        let bc = entry.barcode.trim();
        let bc_opt: Option<&str> = if bc.is_empty() { None } else { Some(bc) };
        let mut target_id: Option<i64> = entry.matched_item_id;
        if target_id.is_none() && bc_opt.is_some() {
            target_id = conn.query_row("SELECT id FROM items WHERE barcode = ?1", params![bc], |r| r.get(0)).ok();
        }
        if target_id.is_none() {
            target_id = conn.query_row("SELECT id FROM items WHERE LOWER(name) = LOWER(?1)", params![entry.name.trim()], |r| r.get(0)).ok();
        }
        if let Some(id) = target_id {
            let cur_qty: i64 = conn.query_row("SELECT quantity FROM items WHERE id = ?1", params![id], |r| r.get(0)).unwrap_or(0);
            let cur_bc: Option<String> = conn.query_row("SELECT barcode FROM items WHERE id = ?1", params![id], |r| r.get(0)).unwrap_or(None);
            let next_bc = cur_bc.or_else(|| bc_opt.map(|s| s.to_string()));
            let _ = conn.execute(
                "UPDATE items SET quantity=?1, barcode=?2, manual_list=0, running_low=0, need_qty=0, in_cart=0, cart_qty=0, updated_by=?3, updated_at=?4 WHERE id=?5",
                params![cur_qty + entry.quantity.max(1), next_bc, user.username, ts, id],
            );
        } else {
            let _ = conn.execute(
                "INSERT INTO items (name, category, location, quantity, min_quantity, unit, barcode, manual_list, in_cart, cart_qty, notes, updated_by, updated_at, created_at)
                 VALUES (?1, 'Groceries', 'Pantry', ?2, 1, '', ?3, 0, 0, 0, '', ?4, ?5, ?5)",
                params![entry.name.trim(), entry.quantity.max(1), bc_opt, user.username, ts],
            );
        }
        applied += 1;
    }
    broadcast(&st, "items_updated");
    Ok(Json(json!({ "applied_count": applied })))
}

async fn sse_events(
    State(st): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Result<Sse<impl tokio_stream::Stream<Item = Result<Event, Infallible>>>, (StatusCode, Json<Value>)> {
    {
        let _g = st.db_lock.lock().unwrap();
        let conn = open_db(&st.db_path)?;
        let _user = auth_user(&conn, extract_token(&headers, &q))?;
    }
    let rx = st.tx.subscribe();
    let stream = BroadcastStream::new(rx).filter_map(|msg| match msg {
        Ok(text) => Some(Ok(Event::default().data(text))),
        Err(_) => None,
    });
    Ok(Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(20))))
}

async fn serve_static_file(State(st): State<AppState>, req_path: String) -> Response {
    let clean = req_path.trim_start_matches('/');
    let rel = if clean.is_empty() { "index.html" } else { clean };
    let candidate = st.static_dir.join(rel);
    let file_path = if candidate.is_file() {
        candidate
    } else {
        st.static_dir.join("index.html")
    };
    match std::fs::read(&file_path) {
        Ok(bytes) => {
            let mime = match file_path.extension().and_then(|s| s.to_str()).unwrap_or("") {
                "html" => "text/html; charset=utf-8",
                "js" => "application/javascript; charset=utf-8",
                "css" => "text/css; charset=utf-8",
                "json" => "application/json; charset=utf-8",
                "svg" => "image/svg+xml",
                "png" => "image/png",
                _ => "application/octet-stream",
            };
            ([(header::CONTENT_TYPE, mime)], bytes).into_response()
        }
        Err(_) => (StatusCode::NOT_FOUND, "Not found").into_response(),
    }
}

async fn serve_root(st: State<AppState>) -> Response {
    serve_static_file(st, "index.html".to_string()).await
}

async fn serve_fallback(st: State<AppState>, AxumPath(p): AxumPath<String>) -> Response {
    if p.starts_with("api/") {
        return (StatusCode::NOT_FOUND, Json(json!({ "detail": "Not found" }))).into_response();
    }
    serve_static_file(st, p).await
}

pub async fn run_server(db_path: PathBuf, static_dir: PathBuf, port: u16) -> Result<(), String> {
    init_db(&db_path)?;
    let (tx, _) = broadcast::channel::<String>(64);
    let state = AppState {
        db_path,
        static_dir,
        port,
        tx,
        db_lock: Arc::new(Mutex::new(())),
    };

    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods([Method::GET, Method::POST, Method::PATCH, Method::DELETE, Method::OPTIONS])
        .allow_headers(Any);

    let app = Router::new()
        .route("/api/health", get(health))
        .route("/api/host/info", get(host_info))
        .route("/api/auth/status", get(auth_status))
        .route("/api/auth/setup", post(auth_setup))
        .route("/api/auth/login", post(auth_login))
        .route("/api/auth/logout", post(auth_logout))
        .route("/api/auth/join", post(auth_join))
        .route("/api/members", get(list_members).post(create_member))
        .route("/api/members/:id", delete(delete_member))
        .route("/api/invites", post(create_invite))
        .route("/api/invites/:code", delete(delete_invite))
        .route("/api/server/reset", post(reset_server))
        .route("/api/items", get(list_items).post(create_item))
        .route("/api/items/reorder", post(reorder_items))
        .route("/api/items/:id", patch(update_item).delete(delete_item))
        .route("/api/items/:id/adjust", post(adjust_item))
        .route("/api/items/:id/mark-out", post(mark_out))
        .route("/api/items/:id/toggle-low", post(toggle_low))
        .route("/api/shopping/checkout", post(shopping_checkout))
        .route("/api/barcode/scan", post(barcode_scan))
        .route("/api/receipt/commit", post(receipt_commit))
        .route("/api/events", get(sse_events))
        .route("/", get(serve_root))
        .route("/*path", get(serve_fallback))
        .layer(cors)
        .with_state(state);

    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    let listener = tokio::net::TcpListener::bind(addr).await.map_err(|e| e.to_string())?;
    axum::serve(listener, app).await.map_err(|e| e.to_string())
}
