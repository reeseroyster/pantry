import asyncio
import hashlib
import hmac
import json
import os
import secrets
import sqlite3
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import Cookie, Depends, FastAPI, File, Header, HTTPException, Query, Request, Response, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from receipt_ocr import clean_receipt_lines, parse_receipt_image

APP_DIR = Path(__file__).resolve().parent
STATIC_DIR = APP_DIR / "static"
APP_NAME = os.environ.get("PANTRY_APP_NAME", "Pantry")
DATA_DIR = Path(os.environ.get("PANTRY_DATA", Path.home() / ".local/share/pantry"))
DB_PATH = DATA_DIR / "pantry.db"
SESSION_COOKIE = "pantry_session"
SESSION_TTL_SECONDS = 60 * 60 * 24 * 90  # 90 days

DEFAULT_CATEGORIES = [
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
]

DEFAULT_LOCATIONS = [
    "Fridge",
    "Freezer",
    "Pantry",
    "Kitchen",
    "Bathroom",
    "Laundry",
    "Storage",
]

app = FastAPI(title=APP_NAME, docs_url=None, redoc_url=None, openapi_url=None)

app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=r"^(https://appassets\.androidplatform\.net|pantry://.*|tauri://.*|https?://tauri\.localhost|capacitor://.*|http://localhost(:\d+)?|https://.*)$",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# In-memory sliding-window rate limiter for failed auth attempts (5 per 15 min per IP)
AUTH_RATE_WINDOW = 15 * 60
AUTH_RATE_MAX = 5
_auth_failures: dict[str, list[float]] = {}


def client_ip(request: Request) -> str:
    xff = request.headers.get("x-forwarded-for")
    if xff:
        return xff.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


def check_auth_rate_limit(request: Request) -> str:
    ip = client_ip(request)
    now = time.monotonic()
    recent = [t for t in _auth_failures.get(ip, []) if now - t < AUTH_RATE_WINDOW]
    _auth_failures[ip] = recent
    if len(recent) >= AUTH_RATE_MAX:
        raise HTTPException(
            status_code=429,
            detail="Too many failed attempts. Please wait 15 minutes and try again.",
        )
    return ip


def record_auth_failure(ip: str) -> None:
    now = time.monotonic()
    recent = [t for t in _auth_failures.get(ip, []) if now - t < AUTH_RATE_WINDOW]
    recent.append(now)
    _auth_failures[ip] = recent


def clear_auth_failures(ip: str) -> None:
    _auth_failures.pop(ip, None)


@app.middleware("http")
async def security_headers(request: Request, call_next):
    resp = await call_next(request)
    resp.headers["X-Content-Type-Options"] = "nosniff"
    resp.headers["X-Frame-Options"] = "DENY"
    resp.headers["Referrer-Policy"] = "no-referrer"
    return resp

# Live SSE subscribers for instant family sync
_subscribers: set[asyncio.Queue[str]] = set()


async def broadcast(event: str, payload: dict[str, Any] | None = None) -> None:
    msg = json.dumps({"event": event, "data": payload or {}, "ts": now_iso()})
    dead = []
    for q in list(_subscribers):
        try:
            q.put_nowait(msg)
        except asyncio.QueueFull:
            dead.append(q)
    for q in dead:
        _subscribers.discard(q)


def now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def hash_password(password: str, salt: str | None = None) -> str:
    salt = salt or secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 200_000)
    return f"pbkdf2$200000${salt}${dk.hex()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        scheme, iters, salt, digest = stored.split("$", 3)
        if scheme != "pbkdf2":
            return False
        dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), int(iters))
        return hmac.compare_digest(dk.hex(), digest)
    except Exception:
        return False


def init_db() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(DB_PATH) as conn:
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA foreign_keys=ON;")
        conn.executescript(
            """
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
                in_cart INTEGER NOT NULL DEFAULT 0,
                cart_qty INTEGER NOT NULL DEFAULT 0,
                notes TEXT NOT NULL DEFAULT '',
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
            """
        )
        conn.execute(
            "INSERT OR IGNORE INTO settings(key, value) VALUES ('household_name', 'My Household')"
        )
        # Migration: add sort_order and running_low columns if missing on existing DBs
        cols = [r[1] for r in conn.execute("PRAGMA table_info(items)").fetchall()]
        if "sort_order" not in cols:
            conn.execute("ALTER TABLE items ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0")
            rows = conn.execute("SELECT id FROM items ORDER BY LOWER(name) ASC").fetchall()
            for idx, r in enumerate(rows):
                conn.execute("UPDATE items SET sort_order = ? WHERE id = ?", (idx, r[0]))
        if "running_low" not in cols:
            conn.execute("ALTER TABLE items ADD COLUMN running_low INTEGER NOT NULL DEFAULT 0")
        if "need_qty" not in cols:
            conn.execute("ALTER TABLE items ADD COLUMN need_qty INTEGER NOT NULL DEFAULT 0")
        conn.commit()


@contextmanager
def get_db():
    conn = sqlite3.connect(DB_PATH, timeout=15)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys=ON;")
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def log_activity(conn: sqlite3.Connection, username: str, action: str, detail: str) -> None:
    conn.execute(
        "INSERT INTO activity (username, action, detail, created_at) VALUES (?, ?, ?, ?)",
        (username, action, detail, now_iso()),
    )
    conn.execute(
        "DELETE FROM activity WHERE id NOT IN (SELECT id FROM activity ORDER BY id DESC LIMIT 100)"
    )


def serialize_item(row: sqlite3.Row) -> dict[str, Any]:
    qty = int(row["quantity"])
    min_q = int(row["min_quantity"])
    manual = bool(row["manual_list"])
    running_low_flag = bool(row["running_low"]) if "running_low" in row.keys() else False
    custom_need = int(row["need_qty"]) if "need_qty" in row.keys() else 0
    shortage = max(0, min_q - qty)
    is_out = qty == 0 and (min_q > 0 or manual)
    is_running_low = qty > 0 and (running_low_flag or shortage > 0)
    on_list = is_out or is_running_low or manual
    default_needed = shortage if shortage > 0 else (1 if (running_low_flag or manual) else 0)
    needed = custom_need if (on_list and custom_need > 0) else default_needed
    return {
        "id": row["id"],
        "name": row["name"],
        "category": row["category"],
        "location": row["location"],
        "quantity": qty,
        "min_quantity": min_q,
        "unit": row["unit"],
        "barcode": row["barcode"] or "",
        "manual_list": manual,
        "running_low": running_low_flag,
        "in_cart": bool(row["in_cart"]),
        "cart_qty": int(row["cart_qty"]),
        "notes": row["notes"],
        "sort_order": int(row["sort_order"]) if "sort_order" in row.keys() else 0,
        "on_list": on_list,
        "is_out": is_out,
        "low_stock": is_running_low,
        "needed": needed,
        "updated_by": row["updated_by"],
        "updated_at": row["updated_at"],
        "created_at": row["created_at"],
    }


def extract_token(
    cookie_token: str | None = Cookie(default=None, alias=SESSION_COOKIE),
    authorization: str | None = Header(default=None),
    token_q: str | None = Query(default=None, alias="token"),
) -> str | None:
    if authorization and authorization.lower().startswith("bearer "):
        return authorization[7:].strip()
    if token_q:
        return token_q.strip()
    return cookie_token


def current_user(session_token: str | None = Depends(extract_token)) -> dict[str, Any]:
    if not session_token:
        raise HTTPException(status_code=401, detail="Not signed in")
    now_ts = int(time.time())
    with get_db() as conn:
        row = conn.execute(
            """
            SELECT u.id, u.username, u.display_name, u.role, s.expires_at
            FROM sessions s
            JOIN users u ON u.id = s.user_id
            WHERE s.token = ?
            """,
            (session_token,),
        ).fetchone()
        if not row or int(row["expires_at"]) < now_ts:
            if row:
                conn.execute("DELETE FROM sessions WHERE token = ?", (session_token,))
            raise HTTPException(status_code=401, detail="Session expired")
        return {
            "id": row["id"],
            "username": row["username"],
            "display_name": row["display_name"],
            "role": row["role"],
        }


def require_admin(user: dict[str, Any] = Depends(current_user)) -> dict[str, Any]:
    if user["role"] != "admin":
        raise HTTPException(status_code=403, detail="Admin access required")
    return user


def set_session_cookie(response: Response, token: str, request: Request) -> None:
    is_https = request.url.scheme == "https" or request.headers.get("x-forwarded-proto") == "https"
    response.set_cookie(
        key=SESSION_COOKIE,
        value=token,
        max_age=SESSION_TTL_SECONDS,
        httponly=True,
        samesite="lax",
        secure=is_https,
        path="/",
    )


def create_session(conn: sqlite3.Connection, user_id: int) -> str:
    token = secrets.token_urlsafe(32)
    expires = int(time.time()) + SESSION_TTL_SECONDS
    conn.execute(
        "INSERT INTO sessions (token, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
        (token, user_id, expires, now_iso()),
    )
    return token


# ---------- Schemas ----------

def validate_password(password: str) -> None:
    if len(password) < 10:
        raise HTTPException(status_code=422, detail="Password must be at least 10 characters")
    if len(password) < 12:
        has_letter = any(c.isalpha() for c in password)
        has_digit = any(c.isdigit() for c in password)
        if not (has_letter and has_digit):
            raise HTTPException(
                status_code=422,
                detail="Use at least 10 characters with a letter and a number, or a 12+ character passphrase",
            )


class SetupRequest(BaseModel):
    household_name: str = Field(default="My Household", min_length=1, max_length=80)
    username: str = Field(..., min_length=2, max_length=32)
    display_name: str = Field(default="", max_length=50)
    password: str = Field(..., min_length=10, max_length=128)


class LoginRequest(BaseModel):
    username: str = Field(..., min_length=1, max_length=32)
    password: str = Field(..., min_length=1, max_length=128)


class JoinRequest(BaseModel):
    invite_code: str = Field(..., min_length=4, max_length=32)
    username: str = Field(..., min_length=2, max_length=32)
    display_name: str = Field(default="", max_length=50)
    password: str = Field(..., min_length=10, max_length=128)


class CreateMemberRequest(BaseModel):
    username: str = Field(..., min_length=2, max_length=32)
    display_name: str = Field(default="", max_length=50)
    password: str = Field(..., min_length=10, max_length=128)
    role: str = Field(default="member")


class ItemCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=120)
    category: str = Field(default="Groceries", max_length=40)
    location: str = Field(default="Pantry", max_length=40)
    quantity: int = Field(default=1, ge=0, le=9999)
    min_quantity: int = Field(default=1, ge=0, le=999)
    unit: str = Field(default="", max_length=24)
    barcode: str = Field(default="", max_length=64)
    manual_list: bool = Field(default=False)
    notes: str = Field(default="", max_length=300)


class ItemUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    category: str | None = Field(default=None, max_length=40)
    location: str | None = Field(default=None, max_length=40)
    quantity: int | None = Field(default=None, ge=0, le=9999)
    min_quantity: int | None = Field(default=None, ge=0, le=999)
    unit: str | None = Field(default=None, max_length=24)
    barcode: str | None = Field(default=None, max_length=64)
    manual_list: bool | None = None
    running_low: bool | None = None
    need_qty: int | None = Field(default=None, ge=0, le=999)
    in_cart: bool | None = None
    cart_qty: int | None = Field(default=None, ge=0, le=999)
    notes: str | None = Field(default=None, max_length=300)


class AdjustRequest(BaseModel):
    delta: int = Field(..., ge=-999, le=999)


class ReorderRequest(BaseModel):
    ids: list[int]


class QuickAddShoppingRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=120)
    category: str = Field(default="Groceries", max_length=40)
    location: str = Field(default="Pantry", max_length=40)
    min_quantity: int = Field(default=1, ge=1, le=999)


class BarcodeScanRequest(BaseModel):
    barcode: str = Field(..., min_length=3, max_length=64)
    mode: str = Field(default="cart")  # cart | restock | consume


class ReceiptCommitEntry(BaseModel):
    name: str = Field(..., min_length=1, max_length=120)
    quantity: int = Field(default=1, ge=1, le=999)
    matched_item_id: int | None = None
    barcode: str = Field(default="", max_length=64)
    category: str = Field(default="Groceries", max_length=40)
    location: str = Field(default="Pantry", max_length=40)


class ReceiptCommitRequest(BaseModel):
    entries: list[ReceiptCommitEntry]


class ReceiptCleanLinesRequest(BaseModel):
    lines: list[str]


# ---------- Health & Auth ----------

@app.on_event("startup")
def on_startup() -> None:
    init_db()


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/auth/status")
def auth_status(session_token: str | None = Depends(extract_token)) -> dict[str, Any]:
    with get_db() as conn:
        user_count = conn.execute("SELECT COUNT(1) FROM users").fetchone()[0]
        hh = conn.execute("SELECT value FROM settings WHERE key='household_name'").fetchone()
        household_name = hh["value"] if hh else "My Household"

        user_obj = None
        if session_token:
            row = conn.execute(
                """
                SELECT u.id, u.username, u.display_name, u.role, s.expires_at
                FROM sessions s JOIN users u ON u.id = s.user_id
                WHERE s.token = ?
                """,
                (session_token,),
            ).fetchone()
            if row and int(row["expires_at"]) >= int(time.time()):
                user_obj = {
                    "id": row["id"],
                    "username": row["username"],
                    "display_name": row["display_name"],
                    "role": row["role"],
                }

    return {
        "initialized": user_count > 0,
        "household_name": household_name,
        "user": user_obj,
        "categories": DEFAULT_CATEGORIES,
        "locations": DEFAULT_LOCATIONS,
    }


@app.post("/api/auth/setup", status_code=201)
def auth_setup(body: SetupRequest, request: Request, response: Response) -> dict[str, Any]:
    validate_password(body.password)
    uname = body.username.strip().lower()
    if not uname.replace("_", "").replace("-", "").isalnum():
        raise HTTPException(status_code=422, detail="Username must be letters, numbers, - or _")
    dname = body.display_name.strip() or uname

    with get_db() as conn:
        if conn.execute("SELECT COUNT(1) FROM users").fetchone()[0] > 0:
            raise HTTPException(status_code=403, detail="Household is already set up")
        conn.execute(
            "INSERT OR REPLACE INTO settings(key, value) VALUES ('household_name', ?)",
            (body.household_name.strip(),),
        )
        cur = conn.execute(
            "INSERT INTO users(username, display_name, password_hash, role, created_at) VALUES (?, ?, ?, 'admin', ?)",
            (uname, dname, hash_password(body.password), now_iso()),
        )
        uid = int(cur.lastrowid)
        token = create_session(conn, uid)
        log_activity(conn, uname, "setup", f"Created household {body.household_name.strip()}")

    set_session_cookie(response, token, request)
    return {"user": {"id": uid, "username": uname, "display_name": dname, "role": "admin"}, "token": token}


@app.post("/api/auth/login")
def auth_login(body: LoginRequest, request: Request, response: Response) -> dict[str, Any]:
    ip = check_auth_rate_limit(request)
    uname = body.username.strip().lower()
    with get_db() as conn:
        row = conn.execute(
            "SELECT id, username, display_name, password_hash, role FROM users WHERE username = ?",
            (uname,),
        ).fetchone()
        if not row or not verify_password(body.password, row["password_hash"]):
            record_auth_failure(ip)
            raise HTTPException(status_code=401, detail="Wrong username or password")
        token = create_session(conn, int(row["id"]))

    clear_auth_failures(ip)
    set_session_cookie(response, token, request)
    return {
        "user": {
            "id": row["id"],
            "username": row["username"],
            "display_name": row["display_name"],
            "role": row["role"],
        },
        "token": token,
    }


@app.post("/api/auth/logout")
def auth_logout(
    response: Response,
    session_token: str | None = Depends(extract_token),
) -> dict[str, bool]:
    if session_token:
        with get_db() as conn:
            conn.execute("DELETE FROM sessions WHERE token = ?", (session_token,))
    response.delete_cookie(SESSION_COOKIE, path="/")
    return {"ok": True}


@app.post("/api/auth/join", status_code=201)
async def auth_join(body: JoinRequest, request: Request, response: Response) -> dict[str, Any]:
    ip = check_auth_rate_limit(request)
    validate_password(body.password)
    code = body.invite_code.strip().upper()
    uname = body.username.strip().lower()
    if not uname.replace("_", "").replace("-", "").isalnum():
        raise HTTPException(status_code=422, detail="Username must be letters, numbers, - or _")
    dname = body.display_name.strip() or uname

    with get_db() as conn:
        inv = conn.execute(
            "SELECT code, expires_at, used_by FROM invites WHERE code = ?", (code,)
        ).fetchone()
        if not inv or inv["used_by"] is not None or int(inv["expires_at"]) < int(time.time()):
            record_auth_failure(ip)
            raise HTTPException(status_code=400, detail="Invite code is invalid or expired")
        try:
            cur = conn.execute(
                "INSERT INTO users(username, display_name, password_hash, role, created_at) VALUES (?, ?, ?, 'member', ?)",
                (uname, dname, hash_password(body.password), now_iso()),
            )
        except sqlite3.IntegrityError:
            raise HTTPException(status_code=409, detail="Username already taken")
        uid = int(cur.lastrowid)
        conn.execute("DELETE FROM invites WHERE code = ?", (code,))
        token = create_session(conn, uid)
        log_activity(conn, uname, "join", f"{dname} joined the household")

    clear_auth_failures(ip)
    set_session_cookie(response, token, request)
    await broadcast("member_updated", {"username": uname})
    return {"user": {"id": uid, "username": uname, "display_name": dname, "role": "member"}, "token": token}


# ---------- Family / Members ----------

@app.get("/api/members")
def list_members(user: dict[str, Any] = Depends(current_user)) -> dict[str, Any]:
    with get_db() as conn:
        members = [
            dict(r)
            for r in conn.execute(
                "SELECT id, username, display_name, role, created_at FROM users ORDER BY id ASC"
            ).fetchall()
        ]
        invites = []
        if user["role"] == "admin":
            now_ts = int(time.time())
            invites = [
                dict(r)
                for r in conn.execute(
                    "SELECT code, expires_at, created_at FROM invites WHERE used_by IS NULL AND expires_at > ? ORDER BY created_at DESC",
                    (now_ts,),
                ).fetchall()
            ]
    return {"members": members, "invites": invites}


@app.post("/api/members", status_code=201)
async def create_member(
    body: CreateMemberRequest, admin: dict[str, Any] = Depends(require_admin)
) -> dict[str, Any]:
    validate_password(body.password)
    uname = body.username.strip().lower()
    if not uname.replace("_", "").replace("-", "").isalnum():
        raise HTTPException(status_code=422, detail="Username must be letters, numbers, - or _")
    role = "admin" if body.role == "admin" else "member"
    dname = body.display_name.strip() or uname
    with get_db() as conn:
        try:
            cur = conn.execute(
                "INSERT INTO users(username, display_name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)",
                (uname, dname, hash_password(body.password), role, now_iso()),
            )
        except sqlite3.IntegrityError:
            raise HTTPException(status_code=409, detail="Username already exists")
        uid = int(cur.lastrowid)
        log_activity(conn, admin["username"], "member_add", f"Added {dname} ({role})")
    await broadcast("member_updated", {"username": uname})
    return {"member": {"id": uid, "username": uname, "display_name": dname, "role": role}}


@app.delete("/api/members/{member_id}")
async def delete_member(member_id: int, admin: dict[str, Any] = Depends(require_admin)) -> dict[str, bool]:
    if member_id == admin["id"]:
        raise HTTPException(status_code=400, detail="Cannot remove yourself")
    with get_db() as conn:
        row = conn.execute("SELECT username FROM users WHERE id = ?", (member_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Member not found")
        conn.execute("DELETE FROM sessions WHERE user_id = ?", (member_id,))
        conn.execute("DELETE FROM users WHERE id = ?", (member_id,))
        log_activity(conn, admin["username"], "member_remove", f"Removed {row['username']}")
    await broadcast("member_updated", {"id": member_id})
    return {"deleted": True}


@app.post("/api/invites", status_code=201)
def create_invite(admin: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
    alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    code = "JOIN-" + "".join(secrets.choice(alphabet) for _ in range(6))
    expires = int(time.time()) + 60 * 60 * 24 * 7  # 7 days
    with get_db() as conn:
        conn.execute(
            "INSERT INTO invites(code, created_by, expires_at, created_at) VALUES (?, ?, ?, ?)",
            (code, admin["id"], expires, now_iso()),
        )
    return {"code": code, "expires_at": expires}


@app.delete("/api/invites/{code}")
async def delete_invite(code: str, user: dict = Depends(require_admin)):
    with get_db() as conn:
        res = conn.execute("DELETE FROM invites WHERE code = ?", (code.upper(),))
        if res.rowcount == 0:
            raise HTTPException(status_code=404, detail="Invite not found")
        log_activity(conn, user["username"], "invite_revoke", f"Revoked invite {code.upper()}")
    await broadcast("member_updated", {})
    return {"deleted": True}


@app.post("/api/server/reset")
async def reset_server(user: dict = Depends(require_admin)):
    with get_db() as conn:
        conn.execute("DELETE FROM items")
        conn.execute("DELETE FROM invites")
        conn.execute("DELETE FROM sessions")
        conn.execute("DELETE FROM activity")
        conn.execute("DELETE FROM users")
        conn.execute("INSERT OR REPLACE INTO settings(key, value) VALUES ('household_name', 'My Household')")
    return {"reset": True}


# ---------- Items & Inventory ----------

@app.get("/api/items")
def list_items(user: dict[str, Any] = Depends(current_user)) -> dict[str, Any]:
    with get_db() as conn:
        rows = conn.execute("SELECT * FROM items ORDER BY sort_order ASC, LOWER(name) ASC").fetchall()
        activity = [
            dict(r)
            for r in conn.execute(
                "SELECT id, username, action, detail, created_at FROM activity ORDER BY id DESC LIMIT 25"
            ).fetchall()
        ]
    return {"items": [serialize_item(r) for r in rows], "activity": activity}


@app.post("/api/items/reorder")
async def reorder_items(
    body: ReorderRequest, user: dict[str, Any] = Depends(current_user)
) -> dict[str, bool]:
    with get_db() as conn:
        for idx, item_id in enumerate(body.ids):
            conn.execute("UPDATE items SET sort_order = ? WHERE id = ?", (idx, item_id))
    await broadcast("items_updated", {"reordered": True})
    return {"ok": True}


@app.post("/api/items", status_code=201)
async def create_item(body: ItemCreate, user: dict[str, Any] = Depends(current_user)) -> dict[str, Any]:
    name = body.name.strip()
    barcode = body.barcode.strip() or None
    ts = now_iso()
    with get_db() as conn:
        try:
            cur = conn.execute(
                """
                INSERT INTO items
                (name, category, location, quantity, min_quantity, unit, barcode, manual_list, in_cart, cart_qty, notes, updated_by, updated_at, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)
                """,
                (
                    name,
                    body.category.strip() or "Groceries",
                    body.location.strip() or "Pantry",
                    body.quantity,
                    body.min_quantity,
                    body.unit.strip(),
                    barcode,
                    1 if body.manual_list else 0,
                    body.notes.strip(),
                    user["username"],
                    ts,
                    ts,
                ),
            )
        except sqlite3.IntegrityError:
            raise HTTPException(status_code=409, detail="That barcode is already assigned to another item")
        row = conn.execute("SELECT * FROM items WHERE id = ?", (cur.lastrowid,)).fetchone()
        log_activity(conn, user["username"], "add_item", f"Added {name} (qty {body.quantity})")
    item = serialize_item(row)
    await broadcast("items_updated", {"id": item["id"]})
    return {"item": item}


@app.patch("/api/items/{item_id}")
async def update_item(
    item_id: int, body: ItemUpdate, user: dict[str, Any] = Depends(current_user)
) -> dict[str, Any]:
    with get_db() as conn:
        existing = conn.execute("SELECT * FROM items WHERE id = ?", (item_id,)).fetchone()
        if not existing:
            raise HTTPException(status_code=404, detail="Item not found")

        updates: dict[str, Any] = {}
        data = body.model_dump(exclude_unset=True)
        for k, v in data.items():
            if k == "barcode":
                updates["barcode"] = (v or "").strip() or None
            elif k in ("manual_list", "in_cart", "running_low"):
                updates[k] = 1 if v else 0
            elif isinstance(v, str):
                updates[k] = v.strip()
            else:
                updates[k] = v

        # If checking into cart and cart_qty wasn't provided, default to needed count
        if updates.get("in_cart") == 1 and "cart_qty" not in updates:
            qty_now = updates.get("quantity", existing["quantity"])
            min_now = updates.get("min_quantity", existing["min_quantity"])
            updates["cart_qty"] = max(1, int(min_now) - int(qty_now))
        elif updates.get("in_cart") == 0 and "cart_qty" not in updates:
            updates["cart_qty"] = 0

        updates["updated_by"] = user["username"]
        updates["updated_at"] = now_iso()

        cols = ", ".join(f"{k} = ?" for k in updates)
        try:
            conn.execute(f"UPDATE items SET {cols} WHERE id = ?", (*updates.values(), item_id))
        except sqlite3.IntegrityError:
            raise HTTPException(status_code=409, detail="Barcode already assigned to another item")
        row = conn.execute("SELECT * FROM items WHERE id = ?", (item_id,)).fetchone()
    item = serialize_item(row)
    await broadcast("items_updated", {"id": item["id"]})
    return {"item": item}


@app.post("/api/items/{item_id}/adjust")
async def adjust_item(
    item_id: int, body: AdjustRequest, user: dict[str, Any] = Depends(current_user)
) -> dict[str, Any]:
    with get_db() as conn:
        row = conn.execute("SELECT * FROM items WHERE id = ?", (item_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Item not found")
        new_qty = max(0, int(row["quantity"]) + body.delta)
        manual = int(row["manual_list"])
        r_low = int(row["running_low"]) if "running_low" in row.keys() else 0
        if body.delta > 0:
            r_low = 0
            if new_qty >= int(row["min_quantity"]):
                manual = 0
        if new_qty == 0:
            r_low = 0
        next_need = 0 if body.delta > 0 else (int(row["need_qty"]) if "need_qty" in row.keys() else 0)
        conn.execute(
            "UPDATE items SET quantity = ?, manual_list = ?, running_low = ?, need_qty = ?, updated_by = ?, updated_at = ? WHERE id = ?",
            (new_qty, manual, r_low, next_need, user["username"], now_iso(), item_id),
        )
        updated = conn.execute("SELECT * FROM items WHERE id = ?", (item_id,)).fetchone()
        verb = "Restocked" if body.delta > 0 else "Used"
        log_activity(conn, user["username"], "adjust", f"{verb} {row['name']} -> {new_qty}")
    item = serialize_item(updated)
    await broadcast("items_updated", {"id": item["id"]})
    return {"item": item}


@app.post("/api/items/{item_id}/mark-out")
async def mark_out(item_id: int, user: dict[str, Any] = Depends(current_user)) -> dict[str, Any]:
    with get_db() as conn:
        row = conn.execute("SELECT * FROM items WHERE id = ?", (item_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Item not found")
        # Ensure min_quantity is at least 1 or manual_list=1 so marking out always adds to shopping list
        min_q = max(1, int(row["min_quantity"]))
        conn.execute(
            "UPDATE items SET quantity = 0, min_quantity = ?, running_low = 0, updated_by = ?, updated_at = ? WHERE id = ?",
            (min_q, user["username"], now_iso(), item_id),
        )
        updated = conn.execute("SELECT * FROM items WHERE id = ?", (item_id,)).fetchone()
        log_activity(conn, user["username"], "mark_out", f"Marked {row['name']} as out")
    item = serialize_item(updated)
    await broadcast("items_updated", {"id": item["id"]})
    return {"item": item}


@app.post("/api/items/{item_id}/toggle-low")
async def toggle_low(item_id: int, user: dict[str, Any] = Depends(current_user)) -> dict[str, Any]:
    with get_db() as conn:
        row = conn.execute("SELECT * FROM items WHERE id = ?", (item_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Item not found")
        cur_low = bool(row["running_low"]) if "running_low" in row.keys() else False
        next_low = 0 if cur_low else 1
        conn.execute(
            "UPDATE items SET running_low = ?, updated_by = ?, updated_at = ? WHERE id = ?",
            (next_low, user["username"], now_iso(), item_id),
        )
        updated = conn.execute("SELECT * FROM items WHERE id = ?", (item_id,)).fetchone()
        verb = "Marked running low" if next_low else "Cleared running low"
        log_activity(conn, user["username"], "toggle_low", f"{verb}: {row['name']}")
    item = serialize_item(updated)
    await broadcast("items_updated", {"id": item["id"]})
    return {"item": item}


@app.delete("/api/items/{item_id}")
async def delete_item(item_id: int, user: dict[str, Any] = Depends(current_user)) -> dict[str, bool]:
    with get_db() as conn:
        row = conn.execute("SELECT name FROM items WHERE id = ?", (item_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Item not found")
        conn.execute("DELETE FROM items WHERE id = ?", (item_id,))
        log_activity(conn, user["username"], "delete", f"Deleted {row['name']}")
    await broadcast("items_updated", {"id": item_id})
    return {"deleted": True}


# ---------- Shopping List ----------

@app.post("/api/shopping/quick-add")
async def shopping_quick_add(
    body: QuickAddShoppingRequest, user: dict[str, Any] = Depends(current_user)
) -> dict[str, Any]:
    name = body.name.strip()
    ts = now_iso()
    with get_db() as conn:
        existing = conn.execute(
            "SELECT * FROM items WHERE LOWER(name) = LOWER(?)", (name,)
        ).fetchone()
        if existing:
            conn.execute(
                "UPDATE items SET manual_list = 1, updated_by = ?, updated_at = ? WHERE id = ?",
                (user["username"], ts, existing["id"]),
            )
            row = conn.execute("SELECT * FROM items WHERE id = ?", (existing["id"],)).fetchone()
            log_activity(conn, user["username"], "list_add", f"Added {row['name']} to shopping list")
            created = False
        else:
            cur = conn.execute(
                """
                INSERT INTO items
                (name, category, location, quantity, min_quantity, unit, barcode, manual_list, in_cart, cart_qty, notes, updated_by, updated_at, created_at)
                VALUES (?, ?, ?, 0, ?, '', NULL, 0, 0, 0, '', ?, ?, ?)
                """,
                (
                    name,
                    body.category.strip() or "Groceries",
                    body.location.strip() or "Pantry",
                    body.min_quantity,
                    user["username"],
                    ts,
                    ts,
                ),
            )
            row = conn.execute("SELECT * FROM items WHERE id = ?", (cur.lastrowid,)).fetchone()
            log_activity(conn, user["username"], "list_add", f"Added new item {name} to shopping list")
            created = True
    item = serialize_item(row)
    await broadcast("items_updated", {"id": item["id"]})
    return {"item": item, "created": created}


@app.post("/api/shopping/checkout")
async def shopping_checkout(user: dict[str, Any] = Depends(current_user)) -> dict[str, Any]:
    ts = now_iso()
    restocked: list[str] = []
    with get_db() as conn:
        rows = conn.execute("SELECT * FROM items WHERE in_cart = 1").fetchall()
        for r in rows:
            add_qty = max(1, int(r["cart_qty"]) or max(1, int(r["min_quantity"]) - int(r["quantity"])))
            new_qty = int(r["quantity"]) + add_qty
            conn.execute(
                """
                UPDATE items
                SET quantity = ?, manual_list = 0, running_low = 0, need_qty = 0, in_cart = 0, cart_qty = 0, updated_by = ?, updated_at = ?
                WHERE id = ?
                """,
                (new_qty, user["username"], ts, r["id"]),
            )
            restocked.append(f"{r['name']} (+{add_qty})")
        if restocked:
            log_activity(
                conn,
                user["username"],
                "checkout",
                f"Restocked {len(restocked)} items: {', '.join(restocked[:5])}",
            )
    await broadcast("items_updated", {"checkout": len(restocked)})
    return {"restocked_count": len(restocked), "restocked": restocked}


# ---------- Barcode Scanning ----------

@app.post("/api/barcode/scan")
async def barcode_scan(
    body: BarcodeScanRequest, user: dict[str, Any] = Depends(current_user)
) -> dict[str, Any]:
    code = body.barcode.strip()
    mode = body.mode if body.mode in ("cart", "restock", "consume") else "cart"
    ts = now_iso()

    with get_db() as conn:
        row = conn.execute("SELECT * FROM items WHERE barcode = ?", (code,)).fetchone()
        if not row:
            return {"found": False, "barcode": code}

        qty = int(row["quantity"])
        min_q = int(row["min_quantity"])
        if mode == "consume":
            new_qty = max(0, qty - 1)
            conn.execute(
                "UPDATE items SET quantity = ?, updated_by = ?, updated_at = ? WHERE id = ?",
                (new_qty, user["username"], ts, row["id"]),
            )
            action_msg = f"Used 1 {row['name']} ({new_qty} left)"
            log_activity(conn, user["username"], "scan_consume", action_msg)
        elif mode == "restock":
            new_qty = qty + 1
            conn.execute(
                """
                UPDATE items
                SET quantity = ?, manual_list = 0, in_cart = 0, cart_qty = 0, updated_by = ?, updated_at = ?
                WHERE id = ?
                """,
                (new_qty, user["username"], ts, row["id"]),
            )
            action_msg = f"Restocked +1 {row['name']} ({new_qty} in stock)"
            log_activity(conn, user["username"], "scan_restock", action_msg)
        else:  # cart
            next_cart = int(row["cart_qty"]) + 1 if row["in_cart"] else max(1, min_q - qty)
            conn.execute(
                "UPDATE items SET in_cart = 1, cart_qty = ?, updated_by = ?, updated_at = ? WHERE id = ?",
                (next_cart, user["username"], ts, row["id"]),
            )
            action_msg = f"Put {row['name']} in cart (x{next_cart})"
            log_activity(conn, user["username"], "scan_cart", action_msg)

        updated = conn.execute("SELECT * FROM items WHERE id = ?", (row["id"],)).fetchone()

    item = serialize_item(updated)
    await broadcast("items_updated", {"id": item["id"]})
    return {"found": True, "mode": mode, "message": action_msg, "item": item}


# ---------- Receipt OCR Scanning ----------

@app.post("/api/receipt/parse")
async def receipt_parse(
    file: UploadFile = File(...), user: dict[str, Any] = Depends(current_user)
) -> dict[str, Any]:
    raw = await file.read()
    if not raw or len(raw) > 15 * 1024 * 1024:
        raise HTTPException(status_code=400, detail="Image must be under 15 MB")

    with get_db() as conn:
        catalog = [serialize_item(r) for r in conn.execute("SELECT * FROM items").fetchall()]

    try:
        result = await asyncio.to_thread(parse_receipt_image, raw, catalog)
    except Exception as e:
        raise HTTPException(status_code=422, detail=f"Could not read receipt image: {e}")

    return result


@app.post("/api/receipt/clean-lines")
async def receipt_clean_lines(
    body: ReceiptCleanLinesRequest, user: dict[str, Any] = Depends(current_user)
) -> dict[str, Any]:
    with get_db() as conn:
        catalog = [serialize_item(r) for r in conn.execute("SELECT * FROM items").fetchall()]
    return await asyncio.to_thread(clean_receipt_lines, body.lines, catalog)


@app.post("/api/receipt/commit")
async def receipt_commit(
    body: ReceiptCommitRequest, user: dict[str, Any] = Depends(current_user)
) -> dict[str, Any]:
    if not body.entries:
        raise HTTPException(status_code=400, detail="No items selected")
    ts = now_iso()
    applied: list[str] = []

    with get_db() as conn:
        for entry in body.entries:
            bc = entry.barcode.strip() or None
            row = None
            if entry.matched_item_id:
                row = conn.execute("SELECT * FROM items WHERE id = ?", (entry.matched_item_id,)).fetchone()
            if not row and bc:
                row = conn.execute("SELECT * FROM items WHERE barcode = ?", (bc,)).fetchone()
            if not row:
                row = conn.execute(
                    "SELECT * FROM items WHERE LOWER(name) = LOWER(?)", (entry.name.strip(),)
                ).fetchone()

            if row:
                new_qty = int(row["quantity"]) + entry.quantity
                # Save receipt barcode onto item if it didn't already have one
                next_bc = row["barcode"] or bc
                try:
                    conn.execute(
                        """
                        UPDATE items
                        SET quantity = ?, barcode = ?, manual_list = 0, running_low = 0, in_cart = 0, cart_qty = 0, updated_by = ?, updated_at = ?
                        WHERE id = ?
                        """,
                        (new_qty, next_bc, user["username"], ts, row["id"]),
                    )
                except sqlite3.IntegrityError:
                    conn.execute(
                        """
                        UPDATE items
                        SET quantity = ?, manual_list = 0, running_low = 0, need_qty = 0, in_cart = 0, cart_qty = 0, updated_by = ?, updated_at = ?
                        WHERE id = ?
                        """,
                        (new_qty, user["username"], ts, row["id"]),
                    )
                applied.append(f"{row['name']} (+{entry.quantity})")
            else:
                try:
                    conn.execute(
                        """
                        INSERT INTO items
                        (name, category, location, quantity, min_quantity, unit, barcode, manual_list, in_cart, cart_qty, notes, updated_by, updated_at, created_at)
                        VALUES (?, ?, ?, ?, 1, '', ?, 0, 0, 0, '', ?, ?, ?)
                        """,
                        (
                            entry.name.strip(),
                            entry.category.strip() or "Groceries",
                            entry.location.strip() or "Pantry",
                            entry.quantity,
                            bc,
                            user["username"],
                            ts,
                            ts,
                        ),
                    )
                except sqlite3.IntegrityError:
                    conn.execute(
                        """
                        INSERT INTO items
                        (name, category, location, quantity, min_quantity, unit, barcode, manual_list, in_cart, cart_qty, notes, updated_by, updated_at, created_at)
                        VALUES (?, ?, ?, ?, 1, '', NULL, 0, 0, 0, '', ?, ?, ?)
                        """,
                        (
                            entry.name.strip(),
                            entry.category.strip() or "Groceries",
                            entry.location.strip() or "Pantry",
                            entry.quantity,
                            user["username"],
                            ts,
                            ts,
                        ),
                    )
                applied.append(f"{entry.name.strip()} (+{entry.quantity}, new)")

        log_activity(
            conn,
            user["username"],
            "receipt",
            f"Scanned receipt: {len(applied)} items ({', '.join(applied[:4])})",
        )

    await broadcast("items_updated", {"receipt": len(applied)})
    return {"applied_count": len(applied), "applied": applied}


# ---------- Live Events (SSE) ----------

@app.get("/api/events")
async def sse_events(request: Request, user: dict[str, Any] = Depends(current_user)):
    queue: asyncio.Queue[str] = asyncio.Queue(maxsize=32)
    _subscribers.add(queue)

    async def gen():
        try:
            yield f"data: {json.dumps({'event': 'connected', 'user': user['username']})}\n\n"
            while True:
                if await request.is_disconnected():
                    break
                try:
                    msg = await asyncio.wait_for(queue.get(), timeout=25.0)
                    yield f"data: {msg}\n\n"
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
        finally:
            _subscribers.discard(queue)

    return StreamingResponse(
        gen(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


# ---------- Static & SPA ----------

app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


@app.get("/manifest.json")
def manifest():
    return FileResponse(STATIC_DIR / "manifest.json", media_type="application/manifest+json")


@app.get("/sw.js")
def service_worker():
    return FileResponse(STATIC_DIR / "sw.js", media_type="application/javascript")


@app.get("/{full_path:path}")
def spa_fallback(full_path: str):
    if full_path.startswith("api/"):
        return JSONResponse({"detail": "Not found"}, status_code=404)
    return FileResponse(STATIC_DIR / "index.html")
