require("dotenv").config();
const express = require("express");
const session = require("express-session");
const SQLiteStore = require("connect-sqlite3")(session);
const Database = require("better-sqlite3");
const bcrypt = require("bcryptjs");
const helmet = require("helmet");
const http = require("http");
const { Server } = require("socket.io");
const path = require("path");
const crypto = require("crypto");

const app = express();
app.set("trust proxy", 1);
const server = http.createServer(app);
const io = new Server(server);
const dbPath = process.env.DB_PATH ? path.resolve(process.env.DB_PATH) : path.join(__dirname, "affitac.db");
const db = new Database(dbPath);
const PORT = Number(process.env.PORT) || 3000;

if (!process.env.SESSION_SECRET || !process.env.ADMIN_PASSWORD) {
  console.error("Set SESSION_SECRET and ADMIN_PASSWORD in .env first.");
  process.exit(1);
}

db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
db.pragma("busy_timeout = 5000");
db.exec(`
CREATE TABLE IF NOT EXISTS users (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 username TEXT UNIQUE NOT NULL,
 password_hash TEXT NOT NULL,
 plan TEXT NOT NULL DEFAULT 'Free',
 balance INTEGER NOT NULL DEFAULT 0,
 banned INTEGER NOT NULL DEFAULT 0,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS licenses (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 user_id INTEGER NOT NULL UNIQUE,
 key_hash TEXT NOT NULL UNIQUE,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 last_seen TEXT,
 server_name TEXT,
 FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS site_settings (
 key TEXT PRIMARY KEY,
 value TEXT NOT NULL
);
`);

const defaultSettings = {
  ai_enabled: "1",
  registration_enabled: "1",
  ai_free_daily_limit: "10",
  ai_pro_daily_limit: "100"
};
const getSetting = key => db.prepare("SELECT value FROM site_settings WHERE key=?").get(key)?.value ?? defaultSettings[key];
for (const [key,value] of Object.entries(defaultSettings)) {
  db.prepare("INSERT OR IGNORE INTO site_settings(key,value) VALUES(?,?)").run(key,value);
}

const adminName = process.env.ADMIN_USERNAME || "bdfka";
const existingAdmin = db.prepare("SELECT id FROM users WHERE username=?").get(adminName);
if (!existingAdmin) {
  const hash = bcrypt.hashSync(process.env.ADMIN_PASSWORD, 12);
  db.prepare("INSERT INTO users(username,password_hash,plan) VALUES(?,?,?)")
    .run(adminName, hash, "Pro");
}

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com", "data:"],
      imgSrc: ["'self'", "data:"],
      connectSrc: ["'self'", "wss:"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      frameAncestors: ["'none'"]
    }
  }
}));
app.use(express.json({ limit: "20kb" }));

// SQLite is suitable for local development only. On Render Free its filesystem is
// ephemeral; use a persistent PostgreSQL adapter before accepting real accounts.
const sessionMiddleware = session({
  store: new SQLiteStore({
    db: process.env.SESSION_DB_NAME || "sessions.sqlite",
    dir: process.env.SESSION_DB_DIR ? path.resolve(process.env.SESSION_DB_DIR) : __dirname
  }),
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  name: "affitac.sid",
  cookie: {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: 7 * 24 * 60 * 60 * 1000
  }
});
app.use(sessionMiddleware);
app.use(express.static(path.join(__dirname, "public")));

function rateLimit({ windowMs, max }) {
  const hits = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const key = req.ip || req.socket.remoteAddress || "unknown";
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) entry = { count: 0, resetAt: now + windowMs };
    entry.count += 1;
    hits.set(key, entry);
    if (hits.size > 10000) {
      for (const [ip, value] of hits) {
        if (value.resetAt <= now || hits.size > 10000) hits.delete(ip);
      }
    }
    if (entry.count > max) {
      res.set("Retry-After", String(Math.max(1, Math.ceil((entry.resetAt - now) / 1000))));
      return res.status(429).json({ error: "Слишком много попыток. Попробуй позже." });
    }
    next();
  };
}

// Browser mutations must originate from this site. The plugin's license endpoint
// is intentionally exempt because Minecraft servers call it directly.
app.use("/api", (req, res, next) => {
  if (req.method === "GET" || req.path === "/license/verify") return next();
  const origin = req.get("origin");
  const fetchSite = req.get("sec-fetch-site");
  if (fetchSite === "cross-site") return res.status(403).json({ error: "Cross-site request rejected" });
  if (origin) {
    try {
      if (new URL(origin).host !== req.get("host")) {
        return res.status(403).json({ error: "Недопустимый источник запроса" });
      }
    } catch {
      return res.status(403).json({ error: "Некорректный источник запроса" });
    }
  }
  next();
});

app.get("/healthz", (req, res) => res.status(200).json({ ok: true }));

const getUser = id => { const user=db.prepare("SELECT id,username,plan,balance,banned,created_at FROM users WHERE id=?").get(id); return user ? {...user,isAdmin:user.username===adminName} : null; };
const requireAuth = (req,res,next) => {
  if (!req.session.userId) return res.status(401).json({error:"Требуется вход"});
  const user = getUser(req.session.userId);
  if (!user || user.banned) { req.session.destroy(()=>{}); return res.status(403).json({error:"Доступ запрещён"}); }
  req.user = user; next();
};
const requireAdmin = (req,res,next) => {
  if (!req.user || req.user.username !== adminName) return res.status(403).json({error:"Недостаточно прав"});
  next();
};
const emitStats = () => {
  const total = db.prepare("SELECT COUNT(*) n FROM users").get().n;
  const pro = db.prepare("SELECT COUNT(*) n FROM users WHERE plan='Pro'").get().n;
  io.to("admins").emit("stats", { users: total, pro });
};

app.get("/api/admin/settings", requireAuth, requireAdmin, (req,res) => {
  res.json({settings:{
    ai_enabled:getSetting("ai_enabled")==="1",
    registration_enabled:getSetting("registration_enabled")==="1",
    ai_free_daily_limit:Number(getSetting("ai_free_daily_limit")),
    ai_pro_daily_limit:Number(getSetting("ai_pro_daily_limit"))
  }});
});
app.post("/api/admin/settings", requireAuth, requireAdmin, (req,res) => {
  const body=req.body||{};
  if (typeof body.ai_enabled!=="boolean" || typeof body.registration_enabled!=="boolean" ||
      !Number.isInteger(body.ai_free_daily_limit) || body.ai_free_daily_limit<0 || body.ai_free_daily_limit>1000 ||
      !Number.isInteger(body.ai_pro_daily_limit) || body.ai_pro_daily_limit<0 || body.ai_pro_daily_limit>5000) {
    return res.status(400).json({error:"Проверь переключатели и лимиты. Free: 0–1000, Pro: 0–5000."});
  }
  const save=db.prepare("INSERT INTO site_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value");
  const tx=db.transaction(()=>{
    save.run("ai_enabled",body.ai_enabled?"1":"0");
    save.run("registration_enabled",body.registration_enabled?"1":"0");
    save.run("ai_free_daily_limit",String(body.ai_free_daily_limit));
    save.run("ai_pro_daily_limit",String(body.ai_pro_daily_limit));
  });
  tx();
  res.json({ok:true});
});

app.post("/api/register", rateLimit({ windowMs: 15 * 60 * 1000, max: 5 }), async (req,res) => {
  if (getSetting("registration_enabled") !== "1") return res.status(403).json({error:"Регистрация временно отключена администратором."});
  const { username, password } = req.body || {};
  if (typeof username !== "string" || !/^[a-zA-Z0-9_]{3,20}$/.test(username) ||
      typeof password !== "string" || password.length < 10 || password.length > 128)
    return res.status(400).json({error:"Логин: 3–20 символов. Пароль: 10–128 символов."});
  try {
    const hash = await bcrypt.hash(password, 12);
    const info = db.prepare("INSERT INTO users(username,password_hash) VALUES(?,?)").run(username, hash);
    const userId = Number(info.lastInsertRowid);
    req.session.regenerate(err => {
      if (err) return res.status(500).json({ error: "Не удалось создать сессию" });
      req.session.userId = userId;
      req.session.save(saveErr => {
        if (saveErr) return res.status(500).json({ error: "Не удалось сохранить сессию" });
        res.json({ user: getUser(userId) });
        emitStats();
      });
    });
  } catch (err) {
    if (err?.code === "SQLITE_CONSTRAINT_UNIQUE") {
      return res.status(409).json({ error: "Такой логин уже занят" });
    }
    console.error("Registration failed:", err?.message || "unknown");
    res.status(500).json({ error: "Не удалось создать аккаунт" });
  }
});
app.post("/api/login", rateLimit({ windowMs: 15 * 60 * 1000, max: 10 }), async (req,res) => {
  const { username, password } = req.body || {};
  if (typeof username !== "string" || typeof password !== "string" ||
      username.length > 64 || password.length > 128) {
    return res.status(400).json({error:"Заполните поля"});
  }
  const row = db.prepare("SELECT * FROM users WHERE username=?").get(username);
  const valid = row && !row.banned && await bcrypt.compare(password, row.password_hash);
  if (!valid) return res.status(401).json({error:"Неверный логин или пароль"});
  req.session.regenerate(err => {
    if (err) return res.status(500).json({ error: "Не удалось создать сессию" });
    req.session.userId = row.id;
    req.session.save(saveErr => {
      if (saveErr) return res.status(500).json({ error: "Не удалось сохранить сессию" });
      res.json({ user: getUser(row.id) });
    });
  });
});
app.post("/api/logout", (req,res) => {
  if (!req.session) return res.json({ ok: true });
  req.session.destroy(err => {
    if (err) return res.status(500).json({ error: "Не удалось завершить сессию" });
    res.clearCookie("affitac.sid", {
      httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production"
    });
    res.json({ ok: true });
  });
});
app.get("/api/me", requireAuth, (req,res) => res.json({user:req.user}));
app.get("/api/stats", requireAuth, requireAdmin, (req,res) => res.json({
  users: db.prepare("SELECT COUNT(*) n FROM users").get().n,
  pro: db.prepare("SELECT COUNT(*) n FROM users WHERE plan='Pro'").get().n
}));
app.get("/api/admin/users", requireAuth, requireAdmin, (req,res) => {
  res.json({users:db.prepare("SELECT id,username,plan,balance,banned,created_at FROM users ORDER BY id DESC").all()});
});
app.post("/api/admin/grant-pro", requireAuth, requireAdmin, (req,res) => {
  const {username} = req.body || {};
  const result = db.prepare("UPDATE users SET plan='Pro' WHERE username=?").run(username);
  if (!result.changes) return res.status(404).json({error:"Пользователь не найден"});
  emitStats(); res.json({ok:true});
});
app.post("/api/admin/balance", requireAuth, requireAdmin, (req,res) => {
  const {username, amount} = req.body || {};
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > 1000000) return res.status(400).json({error:"Некорректная сумма"});
  const result = db.prepare("UPDATE users SET balance=balance+? WHERE username=?").run(amount,username);
  if (!result.changes) return res.status(404).json({error:"Пользователь не найден"});
  res.json({ok:true});
});
app.post("/api/admin/ban", requireAuth, requireAdmin, (req,res) => {
  const {username, banned} = req.body || {};
  if (username === adminName || typeof banned !== "boolean") return res.status(400).json({error:"Недопустимое действие"});
  const result = db.prepare("UPDATE users SET banned=? WHERE username=?").run(banned?1:0,username);
  if (!result.changes) return res.status(404).json({error:"Пользователь не найден"});
  res.json({ok:true});
});
// License keys are only shown once; the database stores SHA-256 hashes.
const hashLicense = key => crypto.createHash("sha256").update(key).digest("hex");
app.post("/api/license/create", requireAuth, (req,res) => {
  if (req.user.plan !== "Pro") return res.status(403).json({error:"Лицензия доступна только на тарифе Pro"});
  const key = "AFFITAC-" + crypto.randomBytes(24).toString("hex").toUpperCase();
  db.prepare(`INSERT INTO licenses(user_id,key_hash) VALUES(?,?)
    ON CONFLICT(user_id) DO UPDATE SET key_hash=excluded.key_hash,created_at=CURRENT_TIMESTAMP,last_seen=NULL,server_name=NULL`)
    .run(req.user.id, hashLicense(key));
  res.json({ok:true,key,message:"Скопируй ключ сейчас: повторно показать его нельзя."});
});
app.post("/api/license/revoke", requireAuth, (req,res) => {
  db.prepare("DELETE FROM licenses WHERE user_id=?").run(req.user.id);
  res.json({ok:true});
});
app.get("/api/license/status", requireAuth, (req,res) => {
  const row=db.prepare("SELECT created_at,last_seen,server_name FROM licenses WHERE user_id=?").get(req.user.id);
  res.json({active:!!row,license:row||null});
});
app.post("/api/license/verify", (req,res) => {
  const auth=req.get("authorization")||"";
  const key=auth.startsWith("Bearer ")?auth.slice(7):"";
  if (!/^AFFITAC-[A-F0-9]{48}$/.test(key)) return res.status(401).json({valid:false,tier:"FREE"});
  const row=db.prepare(`SELECT l.id,l.user_id,u.plan,u.banned FROM licenses l
    JOIN users u ON u.id=l.user_id WHERE l.key_hash=?`).get(hashLicense(key));
  if (!row || row.plan!=="Pro" || row.banned) return res.status(403).json({valid:false,tier:"FREE"});
  const serverName=String((req.body||{}).server||"Minecraft server").slice(0,80);
  db.prepare("UPDATE licenses SET last_seen=CURRENT_TIMESTAMP,server_name=? WHERE id=?").run(serverName,row.id);
  res.json({valid:true,tier:"PRO",product:"AffitAC"});
});


app.get("/api/ai/usage", requireAuth, (req,res) => {
  const today = new Date().toISOString().slice(0,10);
  const limit = Number(getSetting(req.user.plan === "Pro" ? "ai_pro_daily_limit" : "ai_free_daily_limit"));
  const used = db.prepare("SELECT requests FROM ai_usage WHERE user_id=? AND usage_date=?")
    .get(req.user.id, today)?.requests || 0;
  res.json({ used, limit, remaining: Math.max(0, limit - used) });
});

// AffitAC AI assistant. API key stays on the server and is never sent to browsers.
db.exec(`
CREATE TABLE IF NOT EXISTS ai_usage (
 user_id INTEGER NOT NULL,
 usage_date TEXT NOT NULL,
 requests INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(user_id, usage_date),
 FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);
`);
app.post("/api/ai/chat", requireAuth, async (req,res) => {
  if (getSetting("ai_enabled") !== "1") return res.status(503).json({error:"AffitAC AI временно отключён администратором."});
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return res.status(503).json({error:"ИИ пока не настроен: администратору нужно добавить OPENAI_API_KEY."});
  const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";
  if (!message || message.length > 3000) return res.status(400).json({error:"Сообщение должно содержать от 1 до 3000 символов."});
  const historyInput = Array.isArray(req.body?.history) ? req.body.history.slice(-8) : [];
  const history = [];
  for (const item of historyInput) {
    if (!item || !["user", "assistant"].includes(item.role) ||
        typeof item.content !== "string" || !item.content.trim() || item.content.length > 3000) {
      return res.status(400).json({ error: "Некорректная история диалога." });
    }
    history.push({ role: item.role, content: item.content.trim() });
  }
  const today = new Date().toISOString().slice(0,10);
  const limit = Number(getSetting(req.user.plan === "Pro" ? "ai_pro_daily_limit" : "ai_free_daily_limit"));
  if (limit <= 0) return res.status(429).json({ error: "Дневной лимит отключён администратором." });
  // Reserve atomically; concurrent requests cannot exceed the daily limit.
  const reservation = db.prepare(`
    INSERT INTO ai_usage(user_id,usage_date,requests) VALUES(?,?,1)
    ON CONFLICT(user_id,usage_date) DO UPDATE SET requests=ai_usage.requests+1
    WHERE ai_usage.requests < ?
    RETURNING requests
  `).get(req.user.id, today, limit);
  if (!reservation) return res.status(429).json({error:`Дневной лимит исчерпан (${limit} запросов).`});
  const releaseAiSlot = () => {
    db.prepare("UPDATE ai_usage SET requests=MAX(0,requests-1) WHERE user_id=? AND usage_date=?")
      .run(req.user.id, today);
    db.prepare("DELETE FROM ai_usage WHERE user_id=? AND usage_date=? AND requests=0")
      .run(req.user.id, today);
  };
  try {
    const upstream = await fetch(process.env.OPENAI_BASE_URL || "https://api.openai.com/v1/chat/completions", {
      method:"POST",
      headers:{"Authorization":`Bearer ${apiKey}`,"Content-Type":"application/json"},
      body:JSON.stringify({
        model:process.env.OPENAI_MODEL || "gpt-4o-mini",
        temperature:0.4,
        max_tokens:700,
        messages:[
          {role:"system",content:"Ты AffitAC AI — русскоязычный помощник сайта AffitAC, проекта античита Minecraft Java/Paper. Помогай с настройкой Paper 1.21.x, Gradle, Java 21, конфигом, лицензиями, диагностикой, объясняй ограничения античита и риск ложных срабатываний. Отвечай понятно и по делу. Не утверждай, что функция реализована, если это не подтверждено контекстом. Не проси раскрывать пароли, API-ключи или лицензионные секреты. Если вопрос не связан с Minecraft/AffitAC, кратко ответь, что специализируешься на AffitAC и Minecraft."},
          ...history,
          {role:"user",content:message}
        ]
      }),
      signal:AbortSignal.timeout(30000)
    });
    const data = await upstream.json().catch(()=>({}));
    if (!upstream.ok) {
      releaseAiSlot();
      console.error("AI provider error:", upstream.status, data?.error?.message || "unknown");
      return res.status(502).json({error:"ИИ-сервис временно недоступен. Попробуй позже."});
    }
    const answer = data?.choices?.[0]?.message?.content?.trim();
    if (!answer) {
      releaseAiSlot();
      return res.status(502).json({error:"ИИ вернул пустой ответ. Попробуй ещё раз."});
    }
    res.json({answer,used:reservation.requests,limit});
  } catch (err) {
    releaseAiSlot();
    console.error("AI request failed:",err.message);
    res.status(502).json({error:"Не удалось связаться с ИИ-сервисом. Попробуй позже."});
  }
});

io.engine.use(sessionMiddleware);
io.use((socket, next) => {
  const sessionUserId = socket.request.session?.userId;
  const user = sessionUserId ? getUser(sessionUserId) : null;
  if (!user || user.banned) return next(new Error("Unauthorized"));
  socket.data.user = user;
  next();
});
io.on("connection", socket => {
  if (socket.data.user.isAdmin) {
    socket.join("admins");
    emitStats();
  }
});

server.listen(PORT, () => console.log(`AffitAC listening on port ${PORT}`));
