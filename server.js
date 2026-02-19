/**
 * RESISTENCIA OPERATIVOS - server.js (REEMPLAZO COMPLETO)
 * Word 1:
 * - GET  /health
 * - POST /register
 * - POST /markPaid
 * - FREE_LIMIT = 500
 * - FOUNDER_PHONE = 3435064401
 * - Puerto: process.env.PORT (deploy publico Render)
 */

const express = require("express");
const fs = require("fs");
const path = require("path");
const cors = require("cors");

const app = express();

// ===== CONFIG (Word 1) =====
const FREE_LIMIT = parseInt(process.env.FREE_LIMIT || "500", 10);
const FOUNDER_PHONE = (process.env.FOUNDER_PHONE || "3435064401").trim();

// IMPORTANTE: en hosting público, el puerto lo da la plataforma:
const PORT = parseInt(process.env.PORT || "8080", 10);

// DB FILE (simple JSON)
const DB_PATH = process.env.DB_PATH
  ? path.resolve(process.env.DB_PATH)
  : path.join(__dirname, "db.json");

// ===== MIDDLEWARE =====
app.use(cors());
app.use(express.json({ limit: "1mb" }));

// ===== Helpers DB =====
function nowIso() {
  return new Date().toISOString();
}

function safeReadJson(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf-8");
    if (!raw.trim()) return null;
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

function safeWriteJson(filePath, obj) {
  const tmp = filePath + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf-8");
  fs.renameSync(tmp, filePath);
}

function ensureDb() {
  let db = safeReadJson(DB_PATH);
  if (!db || typeof db !== "object") {
    db = {
      meta: {
        createdAt: nowIso(),
        updatedAt: nowIso(),
        freeLimit: FREE_LIMIT,
        founderPhone: FOUNDER_PHONE,
      },
      users: {},
      counters: { nextUserNumber: 1 },
      logs: [],
    };
    safeWriteJson(DB_PATH, db);
  } else {
    db.meta = db.meta || {};
    db.meta.freeLimit = FREE_LIMIT;
    db.meta.founderPhone = FOUNDER_PHONE;
    db.meta.updatedAt = nowIso();

    db.users = db.users || {};
    db.counters = db.counters || { nextUserNumber: 1 };
    if (!Number.isInteger(db.counters.nextUserNumber) || db.counters.nextUserNumber < 1) {
      db.counters.nextUserNumber = 1;
    }
    db.logs = Array.isArray(db.logs) ? db.logs : [];
    safeWriteJson(DB_PATH, db);
  }
  return db;
}

function logEvent(db, type, payload) {
  db.logs.push({ at: nowIso(), type, payload });
  if (db.logs.length > 2000) db.logs.splice(0, db.logs.length - 2000);
}

// Lock simple (1 instancia suele alcanzar)
let _busy = false;
async function withDb(fn) {
  while (_busy) await new Promise((r) => setTimeout(r, 10));
  _busy = true;
  try {
    const db = ensureDb();
    const result = await fn(db);
    db.meta.updatedAt = nowIso();
    safeWriteJson(DB_PATH, db);
    return result;
  } finally {
    _busy = false;
  }
}

function normalizePhone(p) {
  return String(p || "").replace(/\D/g, "").trim();
}

function computeRequiresPayment(userNumber, isPaid) {
  if (isPaid) return false;
  return userNumber >= FREE_LIMIT;
}

// ===== ROUTES =====

// GET /health
app.get("/health", (req, res) => {
  const db = ensureDb();
  res.json({
    ok: true,
    service: "ro_server",
    time: nowIso(),
    freeLimit: FREE_LIMIT,
    founderPhone: FOUNDER_PHONE,
    usersCount: Object.keys(db.users || {}).length,
  });
});

// POST /register
app.post("/register", async (req, res) => {
  try {
    const phone = normalizePhone(req.body?.phone);
    const deviceId = String(req.body?.deviceId || "").trim();

    if (!phone) return res.status(400).json({ error: "phone requerido" });
    if (!deviceId) return res.status(400).json({ error: "deviceId requerido" });

    const result = await withDb(async (db) => {
      if (db.users[phone]) {
        const u = db.users[phone];
        u.devices = Array.isArray(u.devices) ? u.devices : [];
        if (!u.devices.includes(deviceId)) u.devices.push(deviceId);
        u.updatedAt = nowIso();

        const requiresPayment = computeRequiresPayment(u.userNumber, !!u.isPaid);
        logEvent(db, "register_existing", { phone, deviceId, userNumber: u.userNumber });

        return {
          phone: u.phone,
          role: u.role,
          userNumber: u.userNumber,
          freeLimit: FREE_LIMIT,
          isPaid: !!u.isPaid,
          requiresPayment,
        };
      }

      const userNumber = db.counters.nextUserNumber;
      db.counters.nextUserNumber += 1;

      const role = phone === FOUNDER_PHONE ? "founder" : "user";
      const isPaid = phone === FOUNDER_PHONE ? true : false;

      db.users[phone] = {
        phone,
        role,
        userNumber,
        isPaid,
        createdAt: nowIso(),
        updatedAt: nowIso(),
        devices: [deviceId],
      };

      const requiresPayment = computeRequiresPayment(userNumber, isPaid);
      logEvent(db, "register_new", { phone, deviceId, userNumber, role });

      return {
        phone,
        role,
        userNumber,
        freeLimit: FREE_LIMIT,
        isPaid,
        requiresPayment,
      };
    });

    res.json(result);
  } catch (e) {
    res.status(500).json({ error: "server_error", detail: String(e?.message || e) });
  }
});

// POST /markPaid
app.post("/markPaid", async (req, res) => {
  try {
    const adminPhone = normalizePhone(req.body?.adminPhone);
    const phone = normalizePhone(req.body?.phone);
    const paid = !!req.body?.paid;

    if (!adminPhone) return res.status(400).json({ error: "adminPhone requerido" });
    if (!phone) return res.status(400).json({ error: "phone requerido" });

    const result = await withDb(async (db) => {
      const admin = db.users?.[adminPhone];
      if (!admin) return { error: "admin_no_registrado", adminPhone };

      const adminRole = admin.role;
      if (adminRole !== "founder" && adminRole !== "admin") {
        return { error: "no_autorizado", adminPhone, role: adminRole };
      }

      if (!db.users[phone]) {
        const userNumber = db.counters.nextUserNumber;
        db.counters.nextUserNumber += 1;
        db.users[phone] = {
          phone,
          role: "user",
          userNumber,
          isPaid: false,
          createdAt: nowIso(),
          updatedAt: nowIso(),
          devices: [],
        };
      }

      db.users[phone].isPaid = paid;
      db.users[phone].updatedAt = nowIso();

      const u = db.users[phone];
      const requiresPayment = computeRequiresPayment(u.userNumber, !!u.isPaid);
      logEvent(db, "markPaid", { adminPhone, phone, paid });

      return {
        phone: u.phone,
        role: u.role,
        userNumber: u.userNumber,
        freeLimit: FREE_LIMIT,
        isPaid: !!u.isPaid,
        requiresPayment,
      };
    });

    if (result?.error) return res.status(403).json(result);
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: "server_error", detail: String(e?.message || e) });
  }
});

// 404
app.use((req, res) => {
  res.status(404).json({ error: "not_found" });
});

// START
app.listen(PORT, "0.0.0.0", () => {
  ensureDb();
  console.log(`[ro_server] listening on 0.0.0.0:${PORT}`);
  console.log(`[ro_server] FREE_LIMIT=${FREE_LIMIT} FOUNDER_PHONE=${FOUNDER_PHONE}`);
  console.log(`[ro_server] DB_PATH=${DB_PATH}`);
});
