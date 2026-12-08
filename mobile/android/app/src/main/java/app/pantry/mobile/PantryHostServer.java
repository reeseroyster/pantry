package app.pantry.mobile;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.InputStream;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.security.SecureRandom;
import java.text.SimpleDateFormat;
import java.util.Collections;
import java.util.Date;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.TimeZone;

import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.PBEKeySpec;

import fi.iki.elonen.NanoHTTPD;

public class PantryHostServer extends NanoHTTPD {
    public static final int PORT = 8087;
    private static final String[] DEFAULT_CATS = {
            "Groceries", "Dairy & Eggs", "Produce", "Meat & Frozen", "Pantry",
            "Drinks", "Snacks", "Toiletries", "Cleaning", "Paper Goods", "Medicine", "Other"
    };
    private static final String[] DEFAULT_LOCS = {
            "Fridge", "Freezer", "Pantry", "Kitchen", "Bathroom", "Laundry", "Storage"
    };

    private final Context ctx;
    private final DbHelper dbHelper;
    private final SecureRandom rng = new SecureRandom();

    public PantryHostServer(Context context) {
        super("0.0.0.0", PORT);
        this.ctx = context.getApplicationContext();
        this.dbHelper = new DbHelper(this.ctx);
    }

    public static String detectWifiIp() {
        try {
            Enumeration<NetworkInterface> ifaces = NetworkInterface.getNetworkInterfaces();
            String fallback = "127.0.0.1";
            while (ifaces != null && ifaces.hasMoreElements()) {
                NetworkInterface ni = ifaces.nextElement();
                if (!ni.isUp() || ni.isLoopback()) continue;
                String name = ni.getName().toLowerCase(Locale.US);
                if (name.contains("tun") || name.contains("proton") || name.contains("wg") || name.contains("rmnet") || name.contains("ccmni")) {
                    continue;
                }
                for (InetAddress addr : Collections.list(ni.getInetAddresses())) {
                    if (addr instanceof Inet4Address && !addr.isLoopbackAddress()) {
                        String ip = addr.getHostAddress();
                        if (ip == null) continue;
                        if (name.startsWith("wlan") || name.startsWith("eth") || name.startsWith("en")) {
                            return ip;
                        }
                        if (ip.startsWith("192.168.") || ip.startsWith("172.") || ip.startsWith("10.")) {
                            fallback = ip;
                        }
                    }
                }
            }
            return fallback;
        } catch (Exception ignored) {
            return "127.0.0.1";
        }
    }

    private static String nowIso() {
        SimpleDateFormat fmt = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US);
        fmt.setTimeZone(TimeZone.getTimeZone("UTC"));
        return fmt.format(new Date());
    }

    private static long nowTs() {
        return System.currentTimeMillis() / 1000L;
    }

    private String randHex(int bytes) {
        byte[] b = new byte[bytes];
        rng.nextBytes(b);
        StringBuilder sb = new StringBuilder(bytes * 2);
        for (byte x : b) sb.append(String.format("%02x", x));
        return sb.toString();
    }

    private String hashPassword(String pw) throws Exception {
        String salt = randHex(16);
        PBEKeySpec spec = new PBEKeySpec(pw.toCharArray(), salt.getBytes("UTF-8"), 60000, 256);
        byte[] dk = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(spec).getEncoded();
        StringBuilder sb = new StringBuilder(dk.length * 2);
        for (byte x : dk) sb.append(String.format("%02x", x));
        return "pbkdf2$60000$" + salt + "$" + sb;
    }

    private boolean verifyPassword(String pw, String stored) {
        try {
            String[] p = stored.split("\\$", 4);
            if (p.length != 4 || !p[0].equals("pbkdf2")) return false;
            int iters = Integer.parseInt(p[1]);
            PBEKeySpec spec = new PBEKeySpec(pw.toCharArray(), p[2].getBytes("UTF-8"), iters, 256);
            byte[] dk = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(spec).getEncoded();
            StringBuilder sb = new StringBuilder(dk.length * 2);
            for (byte x : dk) sb.append(String.format("%02x", x));
            return sb.toString().equals(p[3]);
        } catch (Exception e) {
            return false;
        }
    }

    private String validatePassword(String pw) {
        if (pw == null || pw.length() < 10) return "Password must be at least 10 characters";
        if (pw.length() < 12) {
            boolean hasL = false, hasD = false;
            for (int i = 0; i < pw.length(); i++) {
                if (Character.isLetter(pw.charAt(i))) hasL = true;
                if (Character.isDigit(pw.charAt(i))) hasD = true;
            }
            if (!(hasL && hasD)) return "Use at least 10 characters with a letter and number, or a 12+ char passphrase";
        }
        return null;
    }

    private Response jsonResp(Response.IStatus status, Object obj) {
        Response r = newFixedLengthResponse(status, "application/json; charset=utf-8", obj.toString());
        r.addHeader("Access-Control-Allow-Origin", "*");
        r.addHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
        r.addHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
        return r;
    }

    private Response errResp(Response.IStatus status, String msg) {
        try {
            return jsonResp(status, new JSONObject().put("detail", msg));
        } catch (Exception e) {
            return newFixedLengthResponse(status, "application/json", "{\"detail\":\"error\"}");
        }
    }

    private JSONObject readBody(IHTTPSession session) {
        try {
            Map<String, String> files = new HashMap<>();
            session.parseBody(files);
            String raw = files.get("postData");
            if (raw == null || raw.trim().isEmpty()) return new JSONObject();
            return new JSONObject(raw);
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    private String extractToken(IHTTPSession session) {
        String auth = session.getHeaders().get("authorization");
        if (auth != null && auth.toLowerCase(Locale.US).startsWith("bearer ")) {
            return auth.substring(7).trim();
        }
        String qTok = session.getParms().get("token");
        if (qTok != null && !qTok.trim().isEmpty()) return qTok.trim();
        String cookie = session.getHeaders().get("cookie");
        if (cookie != null) {
            for (String part : cookie.split(";")) {
                String[] kv = part.trim().split("=", 2);
                if (kv.length == 2 && kv[0].equals("pantry_session")) return kv[1];
            }
        }
        return null;
    }

    private JSONObject authUser(SQLiteDatabase db, IHTTPSession session) {
        String tok = extractToken(session);
        if (tok == null) return null;
        try (Cursor c = db.rawQuery(
                "SELECT u.id, u.username, u.display_name, u.role, s.expires_at " +
                        "FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?",
                new String[]{tok})) {
            if (c.moveToFirst() && c.getLong(4) >= nowTs()) {
                JSONObject u = new JSONObject();
                u.put("id", c.getLong(0));
                u.put("username", c.getString(1));
                u.put("display_name", c.getString(2));
                u.put("role", c.getString(3));
                return u;
            }
        } catch (Exception ignored) {}
        return null;
    }

    private JSONObject serializeItem(Cursor c) throws Exception {
        long id = c.getLong(c.getColumnIndexOrThrow("id"));
        String name = c.getString(c.getColumnIndexOrThrow("name"));
        String cat = c.getString(c.getColumnIndexOrThrow("category"));
        String loc = c.getString(c.getColumnIndexOrThrow("location"));
        int qty = c.getInt(c.getColumnIndexOrThrow("quantity"));
        int minQ = c.getInt(c.getColumnIndexOrThrow("min_quantity"));
        String unit = c.getString(c.getColumnIndexOrThrow("unit"));
        String bc = c.isNull(c.getColumnIndexOrThrow("barcode")) ? "" : c.getString(c.getColumnIndexOrThrow("barcode"));
        boolean manual = c.getInt(c.getColumnIndexOrThrow("manual_list")) != 0;
        boolean rLow = c.getInt(c.getColumnIndexOrThrow("running_low")) != 0;
        int needQty = c.getInt(c.getColumnIndexOrThrow("need_qty"));
        boolean inCart = c.getInt(c.getColumnIndexOrThrow("in_cart")) != 0;
        int cartQty = c.getInt(c.getColumnIndexOrThrow("cart_qty"));
        String notes = c.getString(c.getColumnIndexOrThrow("notes"));
        int sortOrder = c.getInt(c.getColumnIndexOrThrow("sort_order"));

        int shortage = Math.max(0, minQ - qty);
        boolean isOut = qty == 0 && (minQ > 0 || manual);
        boolean isRunningLow = qty > 0 && (rLow || shortage > 0);
        boolean onList = isOut || isRunningLow || manual;
        int defaultNeed = shortage > 0 ? shortage : ((rLow || manual) ? 1 : 0);
        int needed = (onList && needQty > 0) ? needQty : defaultNeed;

        JSONObject o = new JSONObject();
        o.put("id", id);
        o.put("name", name);
        o.put("category", cat);
        o.put("location", loc);
        o.put("quantity", qty);
        o.put("min_quantity", minQ);
        o.put("unit", unit);
        o.put("barcode", bc);
        o.put("manual_list", manual);
        o.put("running_low", rLow);
        o.put("need_qty", needQty);
        o.put("in_cart", inCart);
        o.put("cart_qty", cartQty);
        o.put("notes", notes);
        o.put("sort_order", sortOrder);
        o.put("on_list", onList);
        o.put("is_out", isOut);
        o.put("low_stock", isRunningLow);
        o.put("needed", needed);
        o.put("updated_by", c.getString(c.getColumnIndexOrThrow("updated_by")));
        o.put("updated_at", c.getString(c.getColumnIndexOrThrow("updated_at")));
        o.put("created_at", c.getString(c.getColumnIndexOrThrow("created_at")));
        return o;
    }

    private JSONObject getItemById(SQLiteDatabase db, long id) throws Exception {
        try (Cursor c = db.rawQuery("SELECT * FROM items WHERE id = ?", new String[]{String.valueOf(id)})) {
            if (c.moveToFirst()) return serializeItem(c);
        }
        return null;
    }

    @Override
    public Response serve(IHTTPSession session) {
        Method m = session.getMethod();
        String uri = session.getUri();
        if (m == Method.OPTIONS) {
            return jsonResp(Response.Status.OK, new JSONObject());
        }
        try {
            if (uri.startsWith("/api/")) {
                return handleApi(session, m, uri);
            }
            return serveAsset(uri);
        } catch (Exception e) {
            return errResp(Response.Status.INTERNAL_ERROR, e.getMessage() != null ? e.getMessage() : "Server error");
        }
    }

    private Response serveAsset(String uri) {
        String rel = (uri == null || uri.equals("/") || uri.isEmpty()) ? "index.html" : uri.replaceFirst("^/+", "");
        String assetPath = "www/" + rel;
        try {
            InputStream is = ctx.getAssets().open(assetPath);
            String mime = "application/octet-stream";
            if (rel.endsWith(".html")) mime = "text/html; charset=utf-8";
            else if (rel.endsWith(".js")) mime = "application/javascript; charset=utf-8";
            else if (rel.endsWith(".css")) mime = "text/css; charset=utf-8";
            else if (rel.endsWith(".json")) mime = "application/json; charset=utf-8";
            else if (rel.endsWith(".svg")) mime = "image/svg+xml";
            else if (rel.endsWith(".png")) mime = "image/png";
            return newChunkedResponse(Response.Status.OK, mime, is);
        } catch (Exception e) {
            try {
                return newChunkedResponse(Response.Status.OK, "text/html; charset=utf-8", ctx.getAssets().open("www/index.html"));
            } catch (Exception ex) {
                return newFixedLengthResponse(Response.Status.NOT_FOUND, "text/plain", "Not found");
            }
        }
    }

    private synchronized Response handleApi(IHTTPSession session, Method m, String uri) throws Exception {
        SQLiteDatabase db = dbHelper.getWritableDatabase();

        if (uri.equals("/api/health")) {
            return jsonResp(Response.Status.OK, new JSONObject().put("status", "ok"));
        }

        if (uri.equals("/api/events")) {
            // Minimal SSE keepalive response so EventSource stays connected cleanly
            Response r = newFixedLengthResponse(Response.Status.OK, "text/event-stream", "data: {\"event\":\"connected\"}\n\n");
            r.addHeader("Access-Control-Allow-Origin", "*");
            return r;
        }

        if (uri.equals("/api/auth/status") && m == Method.GET) {
            long ucount = 0;
            try (Cursor c = db.rawQuery("SELECT COUNT(1) FROM users", null)) {
                if (c.moveToFirst()) ucount = c.getLong(0);
            }
            String hh = "My Household";
            try (Cursor c = db.rawQuery("SELECT value FROM settings WHERE key='household_name'", null)) {
                if (c.moveToFirst()) hh = c.getString(0);
            }
            JSONObject user = authUser(db, session);
            JSONObject out = new JSONObject();
            out.put("initialized", ucount > 0);
            out.put("household_name", hh);
            out.put("user", user != null ? user : JSONObject.NULL);
            out.put("categories", new JSONArray(DEFAULT_CATS));
            out.put("locations", new JSONArray(DEFAULT_LOCS));
            out.put("lan_url", "http://" + detectWifiIp() + ":" + PORT);
            return jsonResp(Response.Status.OK, out);
        }

        if (uri.equals("/api/auth/setup") && m == Method.POST) {
            JSONObject body = readBody(session);
            String pw = body.optString("password", "");
            String pwErr = validatePassword(pw);
            if (pwErr != null) return errResp(Response.Status.BAD_REQUEST, pwErr);
            long ucount = 0;
            try (Cursor c = db.rawQuery("SELECT COUNT(1) FROM users", null)) {
                if (c.moveToFirst()) ucount = c.getLong(0);
            }
            if (ucount > 0) return errResp(Response.Status.FORBIDDEN, "Household is already set up");
            String hh = body.optString("household_name", "My Household").trim();
            if (hh.isEmpty()) hh = "My Household";
            String uname = body.optString("username", "").trim().toLowerCase(Locale.US);
            if (uname.length() < 2) return errResp(Response.Status.BAD_REQUEST, "Username too short");
            String dname = body.optString("display_name", "").trim();
            if (dname.isEmpty()) dname = uname;

            ContentValues sv = new ContentValues();
            sv.put("key", "household_name");
            sv.put("value", hh);
            db.insertWithOnConflict("settings", null, sv, SQLiteDatabase.CONFLICT_REPLACE);

            ContentValues uv = new ContentValues();
            uv.put("username", uname);
            uv.put("display_name", dname);
            uv.put("password_hash", hashPassword(pw));
            uv.put("role", "admin");
            uv.put("created_at", nowIso());
            long uid = db.insertOrThrow("users", null, uv);

            String tok = randHex(32);
            ContentValues sess = new ContentValues();
            sess.put("token", tok);
            sess.put("user_id", uid);
            sess.put("expires_at", nowTs() + 60L * 60L * 24L * 90L);
            sess.put("created_at", nowIso());
            db.insertOrThrow("sessions", null, sess);

            JSONObject user = new JSONObject().put("id", uid).put("username", uname).put("display_name", dname).put("role", "admin");
            return jsonResp(Response.Status.CREATED, new JSONObject().put("user", user).put("token", tok));
        }

        if (uri.equals("/api/auth/login") && m == Method.POST) {
            JSONObject body = readBody(session);
            String uname = body.optString("username", "").trim().toLowerCase(Locale.US);
            String pw = body.optString("password", "");
            try (Cursor c = db.rawQuery("SELECT id, username, display_name, password_hash, role FROM users WHERE username=?", new String[]{uname})) {
                if (!c.moveToFirst() || !verifyPassword(pw, c.getString(3))) {
                    return errResp(Response.Status.UNAUTHORIZED, "Wrong username or password");
                }
                long uid = c.getLong(0);
                String tok = randHex(32);
                ContentValues sess = new ContentValues();
                sess.put("token", tok);
                sess.put("user_id", uid);
                sess.put("expires_at", nowTs() + 60L * 60L * 24L * 90L);
                sess.put("created_at", nowIso());
                db.insertOrThrow("sessions", null, sess);
                JSONObject user = new JSONObject().put("id", uid).put("username", c.getString(1)).put("display_name", c.getString(2)).put("role", c.getString(4));
                return jsonResp(Response.Status.OK, new JSONObject().put("user", user).put("token", tok));
            }
        }

        if (uri.equals("/api/auth/logout") && m == Method.POST) {
            String tok = extractToken(session);
            if (tok != null) db.delete("sessions", "token=?", new String[]{tok});
            return jsonResp(Response.Status.OK, new JSONObject().put("ok", true));
        }

        if (uri.equals("/api/auth/join") && m == Method.POST) {
            JSONObject body = readBody(session);
            String pw = body.optString("password", "");
            String pwErr = validatePassword(pw);
            if (pwErr != null) return errResp(Response.Status.BAD_REQUEST, pwErr);
            String code = body.optString("invite_code", "").trim().toUpperCase(Locale.US);
            String uname = body.optString("username", "").trim().toLowerCase(Locale.US);
            try (Cursor c = db.rawQuery("SELECT expires_at, used_by FROM invites WHERE code=?", new String[]{code})) {
                if (!c.moveToFirst() || !c.isNull(1) || c.getLong(0) < nowTs()) {
                    return errResp(Response.Status.BAD_REQUEST, "Invite code is invalid or expired");
                }
            }
            ContentValues uv = new ContentValues();
            uv.put("username", uname);
            uv.put("display_name", uname);
            uv.put("password_hash", hashPassword(pw));
            uv.put("role", "member");
            uv.put("created_at", nowIso());
            long uid = db.insert("users", null, uv);
            if (uid < 0) return errResp(Response.Status.CONFLICT, "Username already taken");
            db.delete("invites", "code=?", new String[]{code});
            String tok = randHex(32);
            ContentValues sess = new ContentValues();
            sess.put("token", tok);
            sess.put("user_id", uid);
            sess.put("expires_at", nowTs() + 60L * 60L * 24L * 90L);
            sess.put("created_at", nowIso());
            db.insertOrThrow("sessions", null, sess);
            JSONObject user = new JSONObject().put("id", uid).put("username", uname).put("display_name", uname).put("role", "member");
            return jsonResp(Response.Status.CREATED, new JSONObject().put("user", user).put("token", tok));
        }

        // Protected endpoints
        JSONObject user = authUser(db, session);
        if (user == null) return errResp(Response.Status.UNAUTHORIZED, "Not signed in");
        String uname = user.getString("username");

        if (uri.equals("/api/members") && m == Method.GET) {
            JSONArray members = new JSONArray();
            try (Cursor c = db.rawQuery("SELECT id, username, display_name, role, created_at FROM users ORDER BY id ASC", null)) {
                while (c.moveToNext()) {
                    members.put(new JSONObject().put("id", c.getLong(0)).put("username", c.getString(1))
                            .put("display_name", c.getString(2)).put("role", c.getString(3)).put("created_at", c.getString(4)));
                }
            }
            JSONArray invites = new JSONArray();
            if ("admin".equals(user.getString("role"))) {
                try (Cursor c = db.rawQuery("SELECT code, expires_at, created_at FROM invites WHERE used_by IS NULL AND expires_at > ? ORDER BY created_at DESC", new String[]{String.valueOf(nowTs())})) {
                    while (c.moveToNext()) {
                        invites.put(new JSONObject().put("code", c.getString(0)).put("expires_at", c.getLong(1)).put("created_at", c.getString(2)));
                    }
                }
            }
            return jsonResp(Response.Status.OK, new JSONObject().put("members", members).put("invites", invites));
        }

        if (uri.startsWith("/api/members/") && m == Method.DELETE) {
            if (!"admin".equals(user.getString("role"))) return errResp(Response.Status.FORBIDDEN, "Admin required");
            long mid = Long.parseLong(uri.substring("/api/members/".length()).trim());
            if (mid == user.getLong("id")) return errResp(Response.Status.BAD_REQUEST, "Cannot remove yourself");
            db.delete("sessions", "user_id=?", new String[]{String.valueOf(mid)});
            db.delete("users", "id=?", new String[]{String.valueOf(mid)});
            return jsonResp(Response.Status.OK, new JSONObject().put("deleted", true));
        }

        if (uri.equals("/api/invites") && m == Method.POST) {
            if (!"admin".equals(user.getString("role"))) return errResp(Response.Status.FORBIDDEN, "Admin required");
            String alpha = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
            StringBuilder sb = new StringBuilder("JOIN-");
            for (int i = 0; i < 6; i++) sb.append(alpha.charAt(rng.nextInt(alpha.length())));
            String code = sb.toString();
            long exp = nowTs() + 60L * 60L * 24L * 7L;
            ContentValues cv = new ContentValues();
            cv.put("code", code);
            cv.put("created_by", user.getLong("id"));
            cv.put("expires_at", exp);
            cv.put("created_at", nowIso());
            db.insertOrThrow("invites", null, cv);
            return jsonResp(Response.Status.CREATED, new JSONObject().put("code", code).put("expires_at", exp));
        }

        if (uri.startsWith("/api/invites/") && m == Method.DELETE) {
            if (!"admin".equals(user.getString("role"))) return errResp(Response.Status.FORBIDDEN, "Admin required");
            String code = uri.substring("/api/invites/".length()).trim().toUpperCase(Locale.US);
            db.delete("invites", "code=?", new String[]{code});
            return jsonResp(Response.Status.OK, new JSONObject().put("deleted", true));
        }

        if (uri.equals("/api/server/reset") && m == Method.POST) {
            if (!"admin".equals(user.getString("role"))) return errResp(Response.Status.FORBIDDEN, "Admin required");
            db.delete("items", null, null);
            db.delete("invites", null, null);
            db.delete("sessions", null, null);
            db.delete("users", null, null);
            db.execSQL("INSERT OR REPLACE INTO settings(key, value) VALUES ('household_name', 'My Household')");
            return jsonResp(Response.Status.OK, new JSONObject().put("reset", true));
        }

        if (uri.equals("/api/items") && m == Method.GET) {
            JSONArray items = new JSONArray();
            try (Cursor c = db.rawQuery("SELECT * FROM items ORDER BY sort_order ASC, LOWER(name) ASC", null)) {
                while (c.moveToNext()) items.put(serializeItem(c));
            }
            return jsonResp(Response.Status.OK, new JSONObject().put("items", items).put("activity", new JSONArray()));
        }

        if (uri.equals("/api/items/reorder") && m == Method.POST) {
            JSONArray ids = readBody(session).optJSONArray("ids");
            if (ids != null) {
                for (int i = 0; i < ids.length(); i++) {
                    ContentValues cv = new ContentValues();
                    cv.put("sort_order", i);
                    db.update("items", cv, "id=?", new String[]{String.valueOf(ids.getLong(i))});
                }
            }
            return jsonResp(Response.Status.OK, new JSONObject().put("ok", true));
        }

        if (uri.equals("/api/items") && m == Method.POST) {
            JSONObject body = readBody(session);
            ContentValues cv = new ContentValues();
            cv.put("name", body.optString("name", "").trim());
            cv.put("category", body.optString("category", "Groceries").trim());
            cv.put("location", body.optString("location", "Pantry").trim());
            cv.put("quantity", Math.max(0, body.optInt("quantity", 1)));
            cv.put("min_quantity", Math.max(0, body.optInt("min_quantity", 1)));
            cv.put("unit", body.optString("unit", "").trim());
            String bc = body.optString("barcode", "").trim();
            if (!bc.isEmpty()) cv.put("barcode", bc);
            cv.put("manual_list", body.optBoolean("manual_list", false) ? 1 : 0);
            cv.put("notes", body.optString("notes", "").trim());
            cv.put("updated_by", uname);
            String ts = nowIso();
            cv.put("updated_at", ts);
            cv.put("created_at", ts);
            long id = db.insert("items", null, cv);
            if (id < 0) return errResp(Response.Status.CONFLICT, "Barcode already assigned to another item");
            return jsonResp(Response.Status.CREATED, new JSONObject().put("item", getItemById(db, id)));
        }

        if (uri.equals("/api/shopping/checkout") && m == Method.POST) {
            int count = 0;
            String ts = nowIso();
            try (Cursor c = db.rawQuery("SELECT id, quantity, cart_qty FROM items WHERE in_cart = 1", null)) {
                while (c.moveToNext()) {
                    long id = c.getLong(0);
                    int nq = c.getInt(1) + Math.max(1, c.getInt(2));
                    ContentValues cv = new ContentValues();
                    cv.put("quantity", nq);
                    cv.put("manual_list", 0);
                    cv.put("running_low", 0);
                    cv.put("need_qty", 0);
                    cv.put("in_cart", 0);
                    cv.put("cart_qty", 0);
                    cv.put("updated_by", uname);
                    cv.put("updated_at", ts);
                    db.update("items", cv, "id=?", new String[]{String.valueOf(id)});
                    count++;
                }
            }
            return jsonResp(Response.Status.OK, new JSONObject().put("restocked_count", count));
        }

        if (uri.equals("/api/barcode/scan") && m == Method.POST) {
            JSONObject body = readBody(session);
            String code = body.optString("barcode", "").trim();
            String mode = body.optString("mode", "cart");
            JSONObject cur = null;
            try (Cursor c = db.rawQuery("SELECT * FROM items WHERE barcode=?", new String[]{code})) {
                if (c.moveToFirst()) cur = serializeItem(c);
            }
            if (cur == null) return jsonResp(Response.Status.OK, new JSONObject().put("found", false).put("barcode", code));
            long id = cur.getLong("id");
            int qty = cur.getInt("quantity");
            ContentValues cv = new ContentValues();
            cv.put("updated_by", uname);
            cv.put("updated_at", nowIso());
            String msg;
            if ("consume".equals(mode)) {
                int nq = Math.max(0, qty - 1);
                cv.put("quantity", nq);
                msg = "Used 1 " + cur.getString("name") + " (" + nq + " left)";
            } else if ("restock".equals(mode)) {
                int nq = qty + 1;
                cv.put("quantity", nq);
                cv.put("manual_list", 0);
                cv.put("running_low", 0);
                cv.put("need_qty", 0);
                cv.put("in_cart", 0);
                cv.put("cart_qty", 0);
                msg = "Restocked +1 " + cur.getString("name");
            } else {
                int nextCart = cur.getBoolean("in_cart") ? cur.getInt("cart_qty") + 1 : Math.max(1, cur.getInt("needed"));
                cv.put("in_cart", 1);
                cv.put("cart_qty", nextCart);
                msg = "Put " + cur.getString("name") + " in cart (x" + nextCart + ")";
            }
            db.update("items", cv, "id=?", new String[]{String.valueOf(id)});
            return jsonResp(Response.Status.OK, new JSONObject().put("found", true).put("mode", mode).put("message", msg).put("item", getItemById(db, id)));
        }

        if (uri.equals("/api/receipt/commit") && m == Method.POST) {
            JSONArray entries = readBody(session).optJSONArray("entries");
            int applied = 0;
            String ts = nowIso();
            if (entries != null) {
                for (int i = 0; i < entries.length(); i++) {
                    JSONObject e = entries.getJSONObject(i);
                    String name = e.optString("name", "Item").trim();
                    int qty = Math.max(1, e.optInt("quantity", 1));
                    String bc = e.optString("barcode", "").trim();
                    long targetId = e.isNull("matched_item_id") ? -1 : e.optLong("matched_item_id", -1);
                    if (targetId < 0 && !bc.isEmpty()) {
                        try (Cursor c = db.rawQuery("SELECT id FROM items WHERE barcode=?", new String[]{bc})) {
                            if (c.moveToFirst()) targetId = c.getLong(0);
                        }
                    }
                    if (targetId >= 0) {
                        JSONObject cur = getItemById(db, targetId);
                        if (cur != null) {
                            ContentValues cv = new ContentValues();
                            cv.put("quantity", cur.getInt("quantity") + qty);
                            if (cur.getString("barcode").isEmpty() && !bc.isEmpty()) cv.put("barcode", bc);
                            cv.put("manual_list", 0);
                            cv.put("running_low", 0);
                            cv.put("need_qty", 0);
                            cv.put("in_cart", 0);
                            cv.put("cart_qty", 0);
                            cv.put("updated_by", uname);
                            cv.put("updated_at", ts);
                            db.update("items", cv, "id=?", new String[]{String.valueOf(targetId)});
                            applied++;
                            continue;
                        }
                    }
                    ContentValues cv = new ContentValues();
                    cv.put("name", name);
                    cv.put("category", "Groceries");
                    cv.put("location", "Pantry");
                    cv.put("quantity", qty);
                    cv.put("min_quantity", 1);
                    cv.put("unit", "");
                    if (!bc.isEmpty()) cv.put("barcode", bc);
                    cv.put("updated_by", uname);
                    cv.put("updated_at", ts);
                    cv.put("created_at", ts);
                    db.insert("items", null, cv);
                    applied++;
                }
            }
            return jsonResp(Response.Status.OK, new JSONObject().put("applied_count", applied));
        }

        // /api/items/{id} routes
        if (uri.startsWith("/api/items/")) {
            String rest = uri.substring("/api/items/".length());
            String[] parts = rest.split("/", 2);
            long id = Long.parseLong(parts[0]);
            String sub = parts.length > 1 ? parts[1] : "";
            JSONObject cur = getItemById(db, id);
            if (cur == null) return errResp(Response.Status.NOT_FOUND, "Item not found");

            if (m == Method.DELETE && sub.isEmpty()) {
                db.delete("items", "id=?", new String[]{String.valueOf(id)});
                return jsonResp(Response.Status.OK, new JSONObject().put("deleted", true));
            }
            if (m == Method.POST && sub.equals("adjust")) {
                int delta = readBody(session).optInt("delta", 0);
                int nq = Math.max(0, cur.getInt("quantity") + delta);
                ContentValues cv = new ContentValues();
                cv.put("quantity", nq);
                if (delta > 0) {
                    cv.put("running_low", 0);
                    cv.put("need_qty", 0);
                    if (nq >= cur.getInt("min_quantity")) cv.put("manual_list", 0);
                }
                if (nq == 0) cv.put("running_low", 0);
                cv.put("updated_by", uname);
                cv.put("updated_at", nowIso());
                db.update("items", cv, "id=?", new String[]{String.valueOf(id)});
                return jsonResp(Response.Status.OK, new JSONObject().put("item", getItemById(db, id)));
            }
            if (m == Method.POST && sub.equals("mark-out")) {
                ContentValues cv = new ContentValues();
                cv.put("quantity", 0);
                cv.put("min_quantity", Math.max(1, cur.getInt("min_quantity")));
                cv.put("running_low", 0);
                cv.put("updated_by", uname);
                cv.put("updated_at", nowIso());
                db.update("items", cv, "id=?", new String[]{String.valueOf(id)});
                return jsonResp(Response.Status.OK, new JSONObject().put("item", getItemById(db, id)));
            }
            if (m == Method.POST && sub.equals("toggle-low")) {
                ContentValues cv = new ContentValues();
                cv.put("running_low", cur.getBoolean("running_low") ? 0 : 1);
                cv.put("updated_by", uname);
                cv.put("updated_at", nowIso());
                db.update("items", cv, "id=?", new String[]{String.valueOf(id)});
                return jsonResp(Response.Status.OK, new JSONObject().put("item", getItemById(db, id)));
            }
            if (m == Method.PATCH && sub.isEmpty()) {
                JSONObject body = readBody(session);
                ContentValues cv = new ContentValues();
                if (body.has("name")) cv.put("name", body.optString("name").trim());
                if (body.has("category")) cv.put("category", body.optString("category").trim());
                if (body.has("quantity")) cv.put("quantity", Math.max(0, body.optInt("quantity")));
                if (body.has("min_quantity")) cv.put("min_quantity", Math.max(0, body.optInt("min_quantity")));
                if (body.has("unit")) cv.put("unit", body.optString("unit").trim());
                if (body.has("barcode")) {
                    String b = body.optString("barcode", "").trim();
                    if (b.isEmpty()) cv.putNull("barcode"); else cv.put("barcode", b);
                }
                if (body.has("manual_list")) cv.put("manual_list", body.optBoolean("manual_list") ? 1 : 0);
                if (body.has("running_low")) cv.put("running_low", body.optBoolean("running_low") ? 1 : 0);
                if (body.has("need_qty")) cv.put("need_qty", Math.max(0, body.optInt("need_qty")));
                if (body.has("in_cart")) {
                    boolean ic = body.optBoolean("in_cart");
                    cv.put("in_cart", ic ? 1 : 0);
                    if (!body.has("cart_qty")) cv.put("cart_qty", ic ? Math.max(1, cur.getInt("needed")) : 0);
                }
                if (body.has("cart_qty")) cv.put("cart_qty", Math.max(0, body.optInt("cart_qty")));
                if (body.has("notes")) cv.put("notes", body.optString("notes").trim());
                cv.put("updated_by", uname);
                cv.put("updated_at", nowIso());
                db.update("items", cv, "id=?", new String[]{String.valueOf(id)});
                return jsonResp(Response.Status.OK, new JSONObject().put("item", getItemById(db, id)));
            }
        }

        return errResp(Response.Status.NOT_FOUND, "Not found");
    }

    private static class DbHelper extends SQLiteOpenHelper {
        DbHelper(Context ctx) { super(ctx, "pantry_host.db", null, 1); }

        @Override
        public void onCreate(SQLiteDatabase db) {
            db.execSQL("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
            db.execSQL("CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', created_at TEXT NOT NULL)");
            db.execSQL("CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires_at INTEGER NOT NULL, created_at TEXT NOT NULL)");
            db.execSQL("CREATE TABLE IF NOT EXISTS invites (code TEXT PRIMARY KEY, created_by INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_by INTEGER DEFAULT NULL, created_at TEXT NOT NULL)");
            db.execSQL("CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, category TEXT NOT NULL DEFAULT 'Groceries', location TEXT NOT NULL DEFAULT 'Pantry', quantity INTEGER NOT NULL DEFAULT 0, min_quantity INTEGER NOT NULL DEFAULT 1, unit TEXT NOT NULL DEFAULT '', barcode TEXT DEFAULT NULL, manual_list INTEGER NOT NULL DEFAULT 0, running_low INTEGER NOT NULL DEFAULT 0, need_qty INTEGER NOT NULL DEFAULT 0, in_cart INTEGER NOT NULL DEFAULT 0, cart_qty INTEGER NOT NULL DEFAULT 0, notes TEXT NOT NULL DEFAULT '', sort_order INTEGER NOT NULL DEFAULT 0, updated_by TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL, created_at TEXT NOT NULL)");
            db.execSQL("INSERT OR IGNORE INTO settings(key, value) VALUES ('household_name', 'My Household')");
        }

        @Override
        public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {}
    }
}
