import { DurableObject } from "cloudflare:workers";

const MINUTE = 60000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
async function sha(text) { const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)); return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join(""); }
async function otpHash(env, contact, code) {
  if (!env.OTP_PEPPER) throw new Error("OTP_PEPPER secret is not configured");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.OTP_PEPPER), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(contact + code));
  return [...new Uint8Array(signature)].map(x => x.toString(16).padStart(2, "0")).join("");
}
function normalise(input) {
  let c = String(input || "").trim().toLowerCase();
  if (c.includes("@")) return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(c) && c.length <= 100 ? c : null;
  c = c.replace(/[\s()-]/g, ""); if (/^0\d{10}$/.test(c)) c = "+234" + c.slice(1);
  return /^\+[1-9]\d{7,14}$/.test(c) ? c : null;
}
async function sendCode(env, contact, code) {
  const text = `Your Cocoa Chat code is ${code}. It expires in 10 minutes. Do not share it.`;
  if (env.DEV_LOG_CODES === "1") { console.log("TEST CODE", contact, code); return true; }
  if (contact.includes("@")) {
    if (!env.BREVO_API_KEY || !env.SENDER_EMAIL) return false;
    const r = await fetch("https://api.brevo.com/v3/smtp/email", { method: "POST", headers: { "api-key": env.BREVO_API_KEY, "content-type": "application/json" }, body: JSON.stringify({ sender: { name: "Cocoa Chat", email: env.SENDER_EMAIL }, to: [{ email: contact }], subject: "Your verification code", textContent: text }) });
    return r.ok;
  }
  if (!env.TERMII_API_KEY || !env.TERMII_SENDER_ID) return false;
  const r = await fetch((env.TERMII_BASE_URL || "https://api.ng.termii.com") + "/api/sms/send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ api_key: env.TERMII_API_KEY, to: contact.slice(1), from: env.TERMII_SENDER_ID, sms: text, type: "plain", channel: env.TERMII_CHANNEL || "dnd" }) });
  return r.ok;
}
function cookie(token) { return `session=${token}; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Strict`; }

export default {
  async fetch(request, env) {
    const url = new URL(request.url), accounts = env.ACCOUNTS.get(env.ACCOUNTS.idFromName("main"));
    const token = (request.headers.get("Cookie") || "").match(/(?:^|;\s*)session=([a-f0-9]{64})/)?.[1];
    const user = token ? await accounts.session(await sha(token)) : null;
    const sameOrigin = request.headers.get("Origin") === url.origin;
    const ws = url.pathname.match(/^\/ws\/([a-f0-9]{64})$/);
    if (ws) {
      if (!sameOrigin || !user || !(await accounts.member(user.contact, ws[1]))) return json({ error: "Forbidden" }, 403);
      if (request.headers.get("Upgrade") !== "websocket") return json({ error: "Expected WebSocket" }, 426);
      const h = new Headers(request.headers); h.set("x-user", user.contact); h.set("x-name", encodeURIComponent(user.name)); h.set("x-room", ws[1]);
      return env.ROOMS.get(env.ROOMS.idFromName(ws[1])).fetch(new Request(request, { headers: h }));
    }
    if (url.pathname === "/api/me" && request.method === "GET") return user ? json(user) : json({ error: "Signed out" }, 401);
    if (url.pathname === "/api/chats" && request.method === "GET") return user ? json(await accounts.chats(user.contact)) : json({ error: "Signed out" }, 401);
    if (url.pathname.startsWith("/api/chat-requests/") && request.method === "GET") {
      if (!user) return json({ error: "Signed out" }, 401);
      const incoming = url.pathname.endsWith("/incoming");
      if (!incoming && !url.pathname.endsWith("/outgoing")) return json({ error: "Not found" }, 404);
      return json(await accounts.listRequests(user.contact, incoming ? "recipient" : "sender"));
    }
    const mediaMatch = url.pathname.match(/^\/api\/media\/([a-f0-9]{64})\/([^/]+)\/([a-f0-9-]+\.(?:jpg|webm|ogg|m4a))$/);
    if (mediaMatch && request.method === "GET") {
      if (!user) return json({ error: "Signed out" }, 401);
      const [, room, encodedOwner, filename] = mediaMatch;
      if (!(await accounts.member(user.contact, room))) return json({ error: "Forbidden" }, 403);
      const key = `${room}/${encodedOwner}/${filename}`, obj = await env.MEDIA?.get(key);
      if (!obj) return json({ error: "Media not found" }, 404);
      return new Response(obj.body, { headers: { "content-type": obj.httpMetadata?.contentType || "application/octet-stream", "cache-control": "private, max-age=300", "x-content-type-options": "nosniff" } });
    }
    if (request.method !== "POST" || !url.pathname.startsWith("/api/")) return json({ error: "Not found" }, 404);
    if (!sameOrigin) return json({ error: "Forbidden" }, 403);
    if (url.pathname === "/api/logout") {
      if (token) await accounts.logout(await sha(token));
      return json({ ok: true }, 200, { "set-cookie": "session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict" });
    }
    if (!user && !["/api/request-code", "/api/verify"].includes(url.pathname)) return json({ error: "Signed out" }, 401);
    if (url.pathname === "/api/media") {
      const declaredLength = Number(request.headers.get("Content-Length") || 0);
      if (declaredLength > 5 * 1024 * 1024 + 65536) return json({ error: "Upload exceeds the maximum allowed size." }, 413);
      if (!env.MEDIA) return json({ error: "Media storage is not configured. Add the MEDIA R2 binding." }, 503);
      const room = url.searchParams.get("room");
      if (!room || !/^[a-f0-9]{64}$/.test(room) || !(await accounts.member(user.contact, room))) return json({ error: "Forbidden" }, 403);
      const form = await request.formData().catch(() => null), file = form?.get("file");
      if (!(file instanceof File)) return json({ error: "Choose a media file." }, 400);
      const mediaType = String(file.type || "").split(";")[0].trim().toLowerCase();
      const isImage = mediaType === "image/jpeg", isAudio = ["audio/webm", "audio/ogg", "audio/mp4", "audio/m4a", "audio/x-m4a"].includes(mediaType);
      const limit = isImage ? 2 * 1024 * 1024 : isAudio ? 5 * 1024 * 1024 : 0;
      if (!limit || file.size < 1 || file.size > limit) return json({ error: "Unsupported media type or file too large." }, 413);
      const reservation = await accounts.reserveMedia(user.contact, file.size);
      if (reservation) return json({ error: reservation }, 413);
      const ext = isImage ? "jpg" : mediaType === "audio/ogg" ? "ogg" : mediaType === "audio/mp4" || mediaType === "audio/m4a" || mediaType === "audio/x-m4a" ? "m4a" : "webm";
      const filename = `${crypto.randomUUID()}.${ext}`, key = `${room}/${encodeURIComponent(user.contact)}/${filename}`;
      try { await env.MEDIA.put(key, file.stream(), { httpMetadata: { contentType: isImage ? "image/jpeg" : mediaType }, customMetadata: { owner: user.contact, size: String(file.size) } }); }
      catch (e) { await accounts.releaseMedia(user.contact, file.size); console.error("media_upload_failed", String(e)); return json({ error: "Media upload failed." }, 502); }
      return json({ url: `/api/media/${room}/${encodeURIComponent(user.contact)}/${filename}`, size: file.size, kind: isImage ? "image" : "audio" });
    }
    const body = url.pathname === "/api/media" ? null : await request.json().catch(() => null);
    if (url.pathname !== "/api/media" && !body) return json({ error: "Bad request" }, 400);
    if (url.pathname === "/api/request-code") {
      const contact = normalise(body.contact); if (!contact) return json({ error: "Enter a valid email address or phone number." }, 400);
      const prefix = env.SMS_PREFIX || "+234"; if (contact.startsWith("+") && !contact.startsWith(prefix)) return json({ error: `Phone sign-up is only open to ${prefix} numbers.` }, 400);
      if (!env.OTP_PEPPER) return json({ error: "Verification is temporarily unavailable. Configure OTP_PEPPER." }, 503);
      const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
      const error = await accounts.newCode(contact, await otpHash(env, contact, code), request.headers.get("CF-Connecting-IP") || "local");
      if (error) return json({ error }, 429);
      const sent = await sendCode(env, contact, code).catch(() => false);
      return sent ? json({ ok: true }) : json({ error: "The code could not be sent. Try again later." }, 502);
    }
    if (url.pathname === "/api/verify") {
      const contact = normalise(body.contact); if (!contact) return json({ error: "Invalid contact." }, 400);
      const fresh = [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, "0")).join("");
      if (!env.OTP_PEPPER) return json({ error: "Verification is temporarily unavailable. Configure OTP_PEPPER." }, 503);
      const result = await accounts.verify(contact, await otpHash(env, contact, String(body.code || "").trim()), String(body.name || "").trim().slice(0, 30), await sha(fresh));
      if (result.error) return json(result, 400);
      return json(result, 200, { "set-cookie": cookie(fresh) });
    }
    if (url.pathname === "/api/chat-requests") {
      const peer = normalise(body.contact); if (!peer) return json({ error: "Enter a valid email address or phone number." }, 400);
      if (peer === user.contact) return json({ error: "You cannot request a chat with yourself." }, 400);
      const peerUser = await accounts.findUser(peer); if (!peerUser) return json({ ok: true, message: "If a Cocoa account exists for that contact, your request can be delivered." }, 202);
      const room = await sha(JSON.stringify([user.contact, peer].sort()));
      const result = await accounts.createRequest(user.contact, peer, room);
      return result.error ? json(result, result.status || 400) : json(result, 201);
    }
    if (url.pathname === "/api/chat-requests/accept" || url.pathname === "/api/chat-requests/decline") {
      const id = String(body.id || ""); if (!id) return json({ error: "Request ID is required." }, 400);
      const result = url.pathname.endsWith("/accept") ? await accounts.acceptRequest(user.contact, id) : await accounts.declineRequest(user.contact, id);
      return result.error ? json(result, result.status || 400) : json(result);
    }
    // Legacy /api/chats POST is deliberately disabled: a conversation requires recipient approval.
    if (url.pathname === "/api/chats") return json({ error: "Direct chat creation is disabled. Send a chat request instead." }, 403);
    return json({ error: "Not found" }, 404);
  }
};

export class Accounts extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env); this.sql = ctx.storage.sql;
    for (const table of ["users(contact TEXT PRIMARY KEY, name TEXT)", "codes(contact TEXT PRIMARY KEY, hash TEXT, expires INTEGER, tries INTEGER)", "sessions(hash TEXT PRIMARY KEY, contact TEXT, expires INTEGER)", "chats(contact TEXT, peer TEXT, room TEXT, creator TEXT, at INTEGER, PRIMARY KEY(contact, peer))", "hits(key TEXT, at INTEGER)", "chat_requests(id TEXT PRIMARY KEY, sender TEXT NOT NULL, recipient TEXT NOT NULL, room TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)", "media_usage(contact TEXT PRIMARY KEY, bytes INTEGER NOT NULL DEFAULT 0)"])
      this.sql.exec("CREATE TABLE IF NOT EXISTS " + table);
    this.sql.exec("CREATE INDEX IF NOT EXISTS idx_requests_recipient ON chat_requests(recipient,status,created_at)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS idx_requests_sender ON chat_requests(sender,status,created_at)");
  }
  count(key, since) { return this.sql.exec("SELECT COUNT(*) AS n FROM hits WHERE key=? AND at>?", key, Date.now() - since).one().n; }
  newCode(contact, hash, ip) {
    const kind = contact.includes("@") ? "email" : "sms"; this.sql.exec("DELETE FROM hits WHERE at<?", Date.now() - DAY);
    if (this.count("c:" + contact, MINUTE)) return "Wait one minute before asking for another code.";
    if (this.count("c:" + contact, HOUR) >= 5 || this.count("ip:" + ip, HOUR) >= 10) return "Too many requests. Try again later.";
    if (this.count(kind, DAY) >= (kind === "sms" ? 100 : 250)) return "Daily limit reached. Try again tomorrow.";
    for (const key of ["c:" + contact, "ip:" + ip, kind]) this.sql.exec("INSERT INTO hits VALUES(?,?)", key, Date.now());
    this.sql.exec("INSERT OR REPLACE INTO codes VALUES(?,?,?,0)", contact, hash, Date.now() + 10 * MINUTE); return null;
  }
  verify(contact, hash, name, sessionHash) {
    const row = this.sql.exec("SELECT * FROM codes WHERE contact=?", contact).toArray()[0];
    if (!row || row.expires < Date.now() || row.tries >= 5) return { error: "Code expired. Ask for a new one." };
    if (row.hash !== hash) { this.sql.exec("UPDATE codes SET tries=tries+1 WHERE contact=?", contact); return { error: "Wrong code." }; }
    let user = this.sql.exec("SELECT * FROM users WHERE contact=?", contact).toArray()[0];
    if (!user) { if (!name) return { error: "Type your name to create your account." }; this.sql.exec("INSERT INTO users VALUES(?,?)", contact, name); user = { contact, name }; }
    this.sql.exec("DELETE FROM codes WHERE contact=?", contact); this.sql.exec("DELETE FROM sessions WHERE expires<?", Date.now());
    this.sql.exec("INSERT INTO sessions VALUES(?,?,?)", sessionHash, contact, Date.now() + 30 * DAY); return user;
  }
  session(hash) { return this.sql.exec("SELECT u.contact, u.name FROM sessions s JOIN users u ON u.contact=s.contact WHERE s.hash=? AND s.expires>?", hash, Date.now()).toArray()[0] || null; }
  logout(hash) { this.sql.exec("DELETE FROM sessions WHERE hash=?", hash); }
  findUser(contact) { return this.sql.exec("SELECT contact,name FROM users WHERE contact=?", contact).toArray()[0] || null; }
  createRequest(sender, recipient, room) {
    if (this.member(sender, room)) return { error: "This conversation already exists." };
    const recent = this.sql.exec("SELECT COUNT(*) AS n FROM chat_requests WHERE sender=? AND created_at>?", sender, Date.now() - DAY).one().n;
    if (recent >= 10) return { error: "You have sent the maximum number of chat requests today.", status: 429 };
    const existing = this.sql.exec("SELECT id,status FROM chat_requests WHERE sender=? AND recipient=?", sender, recipient).toArray()[0];
    if (existing?.status === "pending") return { error: "A request is already pending." };
    if (existing?.status === "accepted") return { error: "This conversation already exists." };
    const reverse = this.sql.exec("SELECT id,status FROM chat_requests WHERE sender=? AND recipient=?", recipient, sender).toArray()[0];
    if (reverse?.status === "pending") return { error: "This person has already sent you a request. Accept it from your incoming requests." };
    const id = crypto.randomUUID(), now = Date.now();
    this.sql.exec("INSERT INTO chat_requests VALUES(?,?,?,?,?,?,?)", id, sender, recipient, room, "pending", now, now);
    return { ok: true, id, status: "pending", message: "Chat request sent." };
  }
  listRequests(contact, side) {
    const col = side === "recipient" ? "recipient" : "sender";
    return this.sql.exec(`SELECT r.id,r.status,r.created_at,u.contact AS peer,u.name AS name FROM chat_requests r JOIN users u ON u.contact=r.${side === "recipient" ? "sender" : "recipient"} WHERE r.${col}=? AND r.status='pending' ORDER BY r.created_at DESC LIMIT 50`, contact).toArray();
  }
  acceptRequest(contact, id) {
    const r = this.sql.exec("SELECT * FROM chat_requests WHERE id=? AND recipient=?", id, contact).toArray()[0];
    if (!r || r.status !== "pending") return { error: "Request not found or no longer pending.", status: 404 };
    const now = Date.now();
    this.sql.exec("UPDATE chat_requests SET status='accepted',updated_at=? WHERE id=? AND recipient=? AND status='pending'", now, id, contact);
    this.sql.exec("INSERT OR IGNORE INTO chats VALUES(?,?,?,?,?)", r.sender, r.recipient, r.room, r.sender, now);
    this.sql.exec("INSERT OR IGNORE INTO chats VALUES(?,?,?,?,?)", r.recipient, r.sender, r.room, r.sender, now);
    return { ok: true, room: r.room, peer: r.sender };
  }
  declineRequest(contact, id) {
    const r = this.sql.exec("UPDATE chat_requests SET status='declined',updated_at=? WHERE id=? AND recipient=? AND status='pending' RETURNING id", Date.now(), id, contact).toArray();
    return r.length ? { ok: true } : { error: "Request not found or no longer pending.", status: 404 };
  }
  member(contact, room) { return this.sql.exec("SELECT 1 FROM chats WHERE contact=? AND room=?", contact, room).toArray().length > 0; }
  chats(contact) { return this.sql.exec("SELECT peer, room FROM chats WHERE contact=? ORDER BY at DESC", contact).toArray(); }
  reserveMedia(contact, bytes) {
    const now = Date.now(); this.sql.exec("DELETE FROM hits WHERE at<?", now - DAY);
    if (this.count("media:" + contact, MINUTE) >= 5 || this.count("media-day:" + contact, DAY) >= 30) return "Media upload rate limit reached. Try again later.";
    this.sql.exec("INSERT INTO hits VALUES(?,?)", "media:" + contact, now); this.sql.exec("INSERT INTO hits VALUES(?,?)", "media-day:" + contact, now);
    const used = this.sql.exec("SELECT bytes FROM media_usage WHERE contact=?", contact).toArray()[0]?.bytes || 0;
    if (used + bytes > 50 * 1024 * 1024) return "Your media storage limit (50 MB) has been reached.";
    this.sql.exec("INSERT INTO media_usage(contact,bytes) VALUES(?,?) ON CONFLICT(contact) DO UPDATE SET bytes=bytes+excluded.bytes", contact, bytes); return null;
  }
  releaseMedia(contact, bytes) { this.sql.exec("UPDATE media_usage SET bytes=MAX(0,bytes-?) WHERE contact=?", bytes, contact); }
}

const KEEP = 200;
export class ChatRoom extends DurableObject {
  constructor(ctx, env) { super(ctx, env); this.env = env; this.sql = ctx.storage.sql; this.sql.exec(`CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT, name TEXT, kind TEXT, body TEXT, reply TEXT, at INTEGER)`); this.sql.exec("CREATE TABLE IF NOT EXISTS rate_hits(owner TEXT,kind TEXT,at INTEGER)"); }
  async fetch(request) {
    const [client, server] = Object.values(new WebSocketPair()); this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ owner: request.headers.get("x-user"), name: decodeURIComponent(request.headers.get("x-name")), room: request.headers.get("x-room"), joined: false });
    return new Response(null, { status: 101, webSocket: client });
  }
  view(row, owner) { const { owner: o, ...msg } = row; return { ...msg, mine: o === owner }; }
  send(ws, data) { try { ws.send(JSON.stringify(data)); } catch {} }
  others(except) { return this.ctx.getWebSockets().filter(s => s !== except && s.deserializeAttachment()?.joined); }
  presence(except) { const list = this.others(except), names = [...new Set(list.map(s => s.deserializeAttachment().name))]; list.forEach(s => this.send(s, { type: "presence", names })); }
  allowed(owner, kind, max, windowMs = MINUTE) {
    const now = Date.now(); this.sql.exec("DELETE FROM rate_hits WHERE at<?", now - HOUR);
    const n = this.sql.exec("SELECT COUNT(*) AS n FROM rate_hits WHERE owner=? AND kind=? AND at>?", owner, kind, now - windowMs).one().n;
    if (n >= max) return false; this.sql.exec("INSERT INTO rate_hits VALUES(?,?,?)", owner, kind, now); return true;
  }
  async webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > 16000) return;
    let d; try { d = JSON.parse(raw); } catch { return; } if (!d) return;
    const me = ws.deserializeAttachment(); if (!me) return;
    if (d.type === "join") { ws.serializeAttachment({ ...me, joined: true }); this.send(ws, { type: "history" }); this.sql.exec("SELECT * FROM messages ORDER BY id").toArray().forEach(r => this.send(ws, { type: "message", message: this.view(r, me.owner) })); this.presence(); return; }
    if (!me.joined) return;
    if (d.type === "typing") { if (!this.allowed(me.owner, "typing", 10, 10000)) return; this.others(ws).forEach(s => this.send(s, { type: "typing", name: me.name })); }
    else if (d.type === "delete") {
      const gone = this.sql.exec("DELETE FROM messages WHERE id=? AND owner=? RETURNING id,kind,body", Number(d.id), me.owner).toArray();
      if (gone.length) {
        const m = gone[0], match = m.body.match(/^\/api\/media\/([a-f0-9]{64})\/([^/]+)\/([a-f0-9-]+\.(?:jpg|webm|ogg|m4a))$/);
        if (match && this.env.MEDIA) { const key = `${match[1]}/${match[2]}/${match[3]}`, obj = await this.env.MEDIA.get(key); if (obj) { await this.env.MEDIA.delete(key); const size = Number(obj.customMetadata?.size || 0); const acc = this.env.ACCOUNTS.get(this.env.ACCOUNTS.idFromName("main")); await acc.releaseMedia(me.owner, size); } }
        this.others().forEach(s => this.send(s, { type: "deleted", id: m.id }));
      }
    } else if (d.type === "message") {
      const kind = d.kind, body = String(d.body || "");
      const isText = kind === "text" && body.trim() && body.length <= 4000;
      const mediaPrefix = `/api/media/${me.room}/${encodeURIComponent(me.owner)}/`;
      const mediaName = body.startsWith(mediaPrefix) ? body.slice(mediaPrefix.length) : "";
      const isMedia = ["image", "audio"].includes(kind) && /^[a-f0-9-]+\.(?:jpg|webm|ogg|m4a)$/.test(mediaName) && ((kind === "image" && mediaName.endsWith(".jpg")) || (kind === "audio" && !mediaName.endsWith(".jpg")));
      if ((!isText && !isMedia) || !this.allowed(me.owner, kind === "text" ? "text" : "media", kind === "text" ? 30 : 5)) return;
      const row = this.sql.exec("INSERT INTO messages(owner,name,kind,body,reply,at) VALUES(?,?,?,?,?,?) RETURNING *", me.owner, me.name, kind, body, String(d.reply || "").slice(0, 120), Date.now()).one();
      this.sql.exec("DELETE FROM messages WHERE id <= ?", row.id - KEEP);
      this.others().forEach(s => this.send(s, { type: "message", message: this.view(row, s.deserializeAttachment().owner) }));
      this.send(ws, { type: "message", message: this.view(row, me.owner) });
    }
  }
  webSocketClose(ws) { this.presence(ws); }
}
