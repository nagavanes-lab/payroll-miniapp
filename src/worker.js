/**
 * Cloudflare Worker + D1:
 * - Подённый учёт зарплаты, ежедневный табель (работал / не работал + описание) и авансы
 * - Админ-панель управления доступом (добавление/удаление по @username и Telegram ID)
 * - Двухфакторный вход по одноразовому 6-значному коду, отправляемому в Telegram
 * - Telegram Bot Webhook (/start, привязка chat_id, кнопка Mini App)
 */

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 дней
const OTP_TTL_MS = 5 * 60 * 1000; // 5 минут

let schemaReady = false;

async function ensureSchema(db) {
  if (schemaReady) return;
  const statements = [
    `CREATE TABLE IF NOT EXISTS employees (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      position TEXT NOT NULL DEFAULT '',
      daily_rate REAL NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT '',
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS daily_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL,
      work_date TEXT NOT NULL,
      worked INTEGER NOT NULL DEFAULT 1,
      daily_rate REAL NOT NULL DEFAULT 0,
      description TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(employee_id, work_date),
      FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS advances (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL,
      advance_date TEXT NOT NULL,
      amount REAL NOT NULL,
      comment TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS payouts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL,
      month TEXT NOT NULL,
      earned_snapshot REAL NOT NULL DEFAULT 0,
      advances_snapshot REAL NOT NULL DEFAULT 0,
      balance_snapshot REAL NOT NULL DEFAULT 0,
      paid_at TEXT NOT NULL,
      UNIQUE(employee_id, month),
      FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS allowed_users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      telegram_id INTEGER,
      username TEXT,
      label TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'user',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS otp_codes (
      telegram_id INTEGER PRIMARY KEY,
      code TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      telegram_id INTEGER NOT NULL,
      username TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS telegram_profiles (
      telegram_id INTEGER PRIMARY KEY,
      username TEXT NOT NULL DEFAULT '',
      first_name TEXT NOT NULL DEFAULT '',
      chat_id INTEGER NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS guest_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      work_date TEXT NOT NULL,
      name TEXT NOT NULL,
      daily_rate REAL NOT NULL DEFAULT 0,
      description TEXT NOT NULL DEFAULT '',
      is_paid INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE INDEX IF NOT EXISTS idx_guest_date ON guest_entries(work_date)`,
    `CREATE INDEX IF NOT EXISTS idx_daily_date ON daily_entries(work_date)`,
    `CREATE INDEX IF NOT EXISTS idx_daily_emp ON daily_entries(employee_id)`,
    `CREATE INDEX IF NOT EXISTS idx_adv_date ON advances(advance_date)`,
    `CREATE INDEX IF NOT EXISTS idx_adv_emp ON advances(employee_id)`,
    `CREATE INDEX IF NOT EXISTS idx_allowed_tid ON allowed_users(telegram_id)`,
    `CREATE INDEX IF NOT EXISTS idx_allowed_uname ON allowed_users(username)`,
  ];
  await db.batch(statements.map((sql) => db.prepare(sql)));

  // Мягкая миграция колонок переработки (не затрагивает существующие данные)
  const empCols = await db.prepare("PRAGMA table_info(employees)").all();
  const empColNames = new Set((empCols.results || []).map((c) => c.name));
  if (!empColNames.has("overtime_rate")) {
    await db.prepare("ALTER TABLE employees ADD COLUMN overtime_rate REAL NOT NULL DEFAULT 0").run();
  }
  if (!empColNames.has("shift_hours")) {
    await db.prepare("ALTER TABLE employees ADD COLUMN shift_hours REAL NOT NULL DEFAULT 8").run();
  }

  const dayCols = await db.prepare("PRAGMA table_info(daily_entries)").all();
  const dayColNames = new Set((dayCols.results || []).map((c) => c.name));
  if (!dayColNames.has("overtime_hours")) {
    await db.prepare("ALTER TABLE daily_entries ADD COLUMN overtime_hours REAL NOT NULL DEFAULT 0").run();
  }
  if (!dayColNames.has("overtime_rate")) {
    await db.prepare("ALTER TABLE daily_entries ADD COLUMN overtime_rate REAL NOT NULL DEFAULT 0").run();
  }
  if (!dayColNames.has("worked_hours")) {
    await db.prepare("ALTER TABLE daily_entries ADD COLUMN worked_hours REAL NOT NULL DEFAULT 0").run();
  }

  const allowedCols = await db.prepare("PRAGMA table_info(allowed_users)").all();
  const allowedColNames = new Set((allowedCols.results || []).map((c) => c.name));
  if (!allowedColNames.has("employee_id")) {
    await db.prepare("ALTER TABLE allowed_users ADD COLUMN employee_id INTEGER").run();
  }

  schemaReady = true;
}

// ---------- Utilities ----------

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function round2(n) {
  if (typeof n === "string") {
    n = n.replace(/\s+/g, "").replace(",", ".");
  }
  const num = Number(n || 0);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 100) / 100;
}

function normalizeUsername(raw) {
  if (!raw) return "";
  return String(raw).trim().replace(/^@+/, "").toLowerCase();
}

function generateOtpCode() {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return String(100000 + (arr[0] % 900000));
}

function generateSessionToken() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- Telegram initData HMAC-SHA256 verification ----------

async function hmacSha256(keyBytes, messageStr) {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(messageStr));
  return new Uint8Array(sig);
}

function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function verifyTelegramInitData(initData, botToken) {
  if (!initData || !botToken) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;

  const pairs = [];
  for (const [k, v] of params.entries()) {
    if (k !== "hash") pairs.push(`${k}=${v}`);
  }
  pairs.sort();
  const dataCheckString = pairs.join("\n");

  const secretKey = await hmacSha256(new TextEncoder().encode("WebAppData"), botToken);
  const computed = toHex(await hmacSha256(secretKey, dataCheckString));
  if (computed !== hash) return null;

  const userRaw = params.get("user");
  const user = userRaw ? JSON.parse(userRaw) : null;
  if (!user || !user.id) return null;

  return {
    id: Number(user.id),
    username: normalizeUsername(user.username || ""),
    first_name: user.first_name || "",
    last_name: user.last_name || "",
  };
}

// ---------- Telegram Bot API helper ----------

async function telegramApi(botToken, method, payload) {
  const cleanToken = String(botToken || "").trim();
  const resp = await fetch(`https://api.telegram.org/bot${cleanToken}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload || {}),
  });
  const text = await resp.text();
  try {
    return JSON.parse(text);
  } catch (_) {
    return { ok: false, error_code: resp.status, description: text.slice(0, 200) };
  }
}

// ---------- Access & Owner logic ----------

function isEnvOwner(env, tgUser) {
  const ownerId = env.OWNER_TELEGRAM_ID ? Number(String(env.OWNER_TELEGRAM_ID).trim()) : null;
  const ownerUname = normalizeUsername(env.OWNER_USERNAME || "");
  if (ownerId && tgUser.id === ownerId) return true;
  if (ownerUname && tgUser.username && tgUser.username === ownerUname) return true;
  return false;
}

async function resolveAllowedUser(db, env, tgUser) {
  // 1. Если прописан владелец в переменных окружения — гарантируем запись в allowed_users
  if (isEnvOwner(env, tgUser)) {
    let row = await db
      .prepare("SELECT * FROM allowed_users WHERE telegram_id = ? OR (username != '' AND username = ?) LIMIT 1")
      .bind(tgUser.id, tgUser.username || "__none__")
      .first();
    if (!row) {
      await db
        .prepare("INSERT INTO allowed_users (telegram_id, username, label, role) VALUES (?, ?, ?, 'owner')")
        .bind(tgUser.id, tgUser.username, tgUser.first_name || "Владелец")
        .run();
      row = await db.prepare("SELECT * FROM allowed_users WHERE telegram_id = ? LIMIT 1").bind(tgUser.id).first();
    } else if (row.role !== "owner" || row.telegram_id !== tgUser.id || row.username !== tgUser.username) {
      await db
        .prepare("UPDATE allowed_users SET telegram_id = ?, username = ?, role = 'owner' WHERE id = ?")
        .bind(tgUser.id, tgUser.username, row.id)
        .run();
      row = await db.prepare("SELECT * FROM allowed_users WHERE id = ?").bind(row.id).first();
    }
    return row;
  }

  // 2. Если база allowed_users ещё полностью пустая и OWNER_* не заданы — первый вошедший становится владельцем!
  const countRow = await db.prepare("SELECT COUNT(*) AS cnt FROM allowed_users").first();
  if ((!env.OWNER_TELEGRAM_ID && !env.OWNER_USERNAME) && countRow && countRow.cnt === 0) {
    await db
      .prepare("INSERT INTO allowed_users (telegram_id, username, label, role) VALUES (?, ?, ?, 'owner')")
      .bind(tgUser.id, tgUser.username, tgUser.first_name || "Владелец")
      .run();
    return db.prepare("SELECT * FROM allowed_users WHERE telegram_id = ? LIMIT 1").bind(tgUser.id).first();
  }

  // 3. Поиск по telegram_id или @username
  let row = await db
    .prepare("SELECT * FROM allowed_users WHERE telegram_id = ? LIMIT 1")
    .bind(tgUser.id)
    .first();

  if (!row && tgUser.username) {
    row = await db
      .prepare("SELECT * FROM allowed_users WHERE username = ? LIMIT 1")
      .bind(tgUser.username)
      .first();
    // При первом визите привязываем telegram_id к найденному @username
    if (row) {
      await db
        .prepare("UPDATE allowed_users SET telegram_id = ?, label = CASE WHEN label = '' THEN ? ELSE label END WHERE id = ?")
        .bind(tgUser.id, tgUser.first_name || "", row.id)
        .run();
      row.telegram_id = tgUser.id;
    }
  } else if (row && tgUser.username && row.username !== tgUser.username) {
    await db.prepare("UPDATE allowed_users SET username = ? WHERE id = ?").bind(tgUser.username, row.id).run();
    row.username = tgUser.username;
  }

  return row || null;
}

async function verifySession(db, telegramId) {
  const now = Date.now();
  const sess = await db
    .prepare("SELECT * FROM sessions WHERE telegram_id = ? AND expires_at > ? LIMIT 1")
    .bind(telegramId, now)
    .first();
  return sess || null;
}

async function grantUserMenuButton(botToken, chatId, httpsOrigin) {
  return telegramApi(botToken, "setChatMenuButton", {
    chat_id: chatId,
    menu_button: {
      type: "web_app",
      text: "Табель и ЗП",
      web_app: { url: httpsOrigin },
    },
  });
}

async function revokeUserMenuButton(botToken, chatId) {
  return telegramApi(botToken, "setChatMenuButton", {
    chat_id: chatId,
    menu_button: { type: "default" },
  });
}

async function authenticateApi(request, env, requireAdmin = false) {
  if (!env.BOT_TOKEN) {
    return { error: jsonResp({ error: "BOT_TOKEN не настроен в переменных Cloudflare Worker." }, 500) };
  }
  const initData = request.headers.get("X-Telegram-Init-Data") || "";
  const tgUser = await verifyTelegramInitData(initData, env.BOT_TOKEN);
  if (!tgUser) {
    return { error: jsonResp({ error: "Откройте приложение внутри Telegram." }, 401) };
  }

  const allowed = await resolveAllowedUser(env.DB, env, tgUser);
  if (!allowed) {
    return {
      error: jsonResp(
        {
          error: "Доступ закрыт. Обратитесь к администратору.",
          code: "NOT_ALLOWED",
          user: tgUser,
        },
        403
      ),
    };
  }

  const session = await verifySession(env.DB, tgUser.id);
  if (!session) {
    return {
      error: jsonResp(
        {
          error: "Сначала пройдите авторизацию в чате с ботом командой /start.",
          code: "CHAT_AUTH_REQUIRED",
          user: tgUser,
          role: allowed.role,
        },
        401
      ),
    };
  }

  if (requireAdmin && allowed.role !== "owner" && allowed.role !== "admin") {
    return { error: jsonResp({ error: "Требуются права администратора." }, 403) };
  }

  return { tgUser, allowed, session };
}

// ---------- Telegram Webhook Handler (авторизация прямо в чате с ботом) ----------

async function handleTelegramWebhook(request, env, origin) {
  if (!env.BOT_TOKEN) return jsonResp({ ok: false, error: "No BOT_TOKEN" }, 500);
  const httpsOrigin = origin.replace(/^http:\/\//i, "https://");
  const update = await request.json().catch(() => ({}));
  const msg = update.message;
  if (!msg || !msg.from || !msg.chat) return jsonResp({ ok: true });

  const from = msg.from;
  const chatId = msg.chat.id;
  const tid = Number(from.id);
  const uname = normalizeUsername(from.username || "");
  const firstName = from.first_name || "";
  const text = (msg.text || "").trim();

  // Сохраняем профиль
  await env.DB.prepare(
    `INSERT INTO telegram_profiles (telegram_id, username, first_name, chat_id, updated_at)
     VALUES (?, ?, ?, ?, datetime('now'))
     ON CONFLICT(telegram_id) DO UPDATE SET
       username = excluded.username,
       first_name = excluded.first_name,
       chat_id = excluded.chat_id,
       updated_at = excluded.updated_at`
  )
    .bind(tid, uname, firstName, chatId)
    .run();

  if (text.startsWith("/myid")) {
    await telegramApi(env.BOT_TOKEN, "sendMessage", {
      chat_id: chatId,
      parse_mode: "HTML",
      text: `Ваш Telegram ID: <code>${tid}</code>` + (uname ? `\nUsername: <code>@${uname}</code>` : ""),
    });
    return jsonResp({ ok: true });
  }

  const allowed = await resolveAllowedUser(env.DB, env, {
    id: tid,
    username: uname,
    first_name: firstName,
  });

  // Нет в списке доступа — скрываем кнопку меню и не пускаем
  if (!allowed) {
    await revokeUserMenuButton(env.BOT_TOKEN, chatId);
    await telegramApi(env.BOT_TOKEN, "sendMessage", {
      chat_id: chatId,
      parse_mode: "HTML",
      text:
        `⛔ <b>Доступ закрыт</b>\n\n` +
        `У вас пока нет доступа к приложению учёта зарплаты.\n` +
        `Передайте администратору ваш ID или @username:\n` +
        `ID: <code>${tid}</code>` +
        (uname ? `\nUsername: <code>@${uname}</code>` : ""),
    });
    return jsonResp({ ok: true });
  }

  // Выход из сессии по команде /logout
  if (text.startsWith("/logout")) {
    await env.DB.prepare("DELETE FROM sessions WHERE telegram_id = ?").bind(tid).run();
    await revokeUserMenuButton(env.BOT_TOKEN, chatId);
    await telegramApi(env.BOT_TOKEN, "sendMessage", {
      chat_id: chatId,
      parse_mode: "HTML",
      text: "🔒 Вы вышли из системы. Чтобы войти снова, отправьте /start.",
    });
    return jsonResp({ ok: true });
  }

  const existingSession = await verifySession(env.DB, tid);

  // Если уже авторизован — при /start сразу показываем кнопку Mini App
  if (existingSession) {
    await grantUserMenuButton(env.BOT_TOKEN, chatId, httpsOrigin);
    if (text.startsWith("/start")) {
      await telegramApi(env.BOT_TOKEN, "sendMessage", {
        chat_id: chatId,
        parse_mode: "HTML",
        text: `✅ <b>Вы авторизованы!</b>\n\nНажмите кнопку ниже (или кнопку «Табель и ЗП» внизу чата), чтобы открыть приложение.`,
        reply_markup: {
          inline_keyboard: [
            [{ text: "📊 Открыть учёт зарплаты", web_app: { url: httpsOrigin } }],
          ],
        },
      });
    }
    return jsonResp({ ok: true });
  }

  // Пользователь в списке доступа, но ещё НЕ авторизован кодом:
  // 1. Если отправил 6 цифр — проверяем код!
  const digits = text.replace(/\s+/g, "");
  if (/^\d{6}$/.test(digits)) {
    const otp = await env.DB.prepare("SELECT * FROM otp_codes WHERE telegram_id = ?")
      .bind(tid)
      .first();

    if (!otp || otp.expires_at < Date.now()) {
      await telegramApi(env.BOT_TOKEN, "sendMessage", {
        chat_id: chatId,
        parse_mode: "HTML",
        text: "⌛ Код истёк. Отправьте /start, чтобы получить новый 6-значный код.",
      });
      return jsonResp({ ok: true });
    }
    if (otp.attempts >= 5) {
      await telegramApi(env.BOT_TOKEN, "sendMessage", {
        chat_id: chatId,
        parse_mode: "HTML",
        text: "⛔ Слишком много неверных попыток. Отправьте /start, чтобы получить новый код.",
      });
      return jsonResp({ ok: true });
    }
    if (otp.code !== digits) {
      await env.DB.prepare("UPDATE otp_codes SET attempts = attempts + 1 WHERE telegram_id = ?")
        .bind(tid)
        .run();
      await telegramApi(env.BOT_TOKEN, "sendMessage", {
        chat_id: chatId,
        parse_mode: "HTML",
        text: "❌ Неверный код. Проверьте цифры и отправьте код ещё раз (или /start для нового кода).",
      });
      return jsonResp({ ok: true });
    }

    // Код верный! Создаём сессию на 30 дней и выдаём персональную кнопку Mini App
    await env.DB.prepare("DELETE FROM otp_codes WHERE telegram_id = ?").bind(tid).run();
    const token = generateSessionToken();
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO sessions (token, telegram_id, username, created_at, expires_at) VALUES (?, ?, ?, ?, ?)"
    )
      .bind(token, tid, uname, now, now + SESSION_TTL_MS)
      .run();

    await grantUserMenuButton(env.BOT_TOKEN, chatId, httpsOrigin);
    await telegramApi(env.BOT_TOKEN, "sendMessage", {
      chat_id: chatId,
      parse_mode: "HTML",
      text:
        `✅ <b>Авторизация успешно пройдена!</b>\n\n` +
        `Теперь вам открыт доступ к приложению. Нажмите кнопку ниже или кнопку «Табель и ЗП» слева от поля ввода.`,
      reply_markup: {
        inline_keyboard: [
          [{ text: "📊 Открыть учёт зарплаты", web_app: { url: httpsOrigin } }],
        ],
      },
    });
    return jsonResp({ ok: true });
  }

  // 2. Иначе (при /start или любом другом сообщении) — высылаем 6-значный код прямо в чат и скрываем кнопку меню!
  await revokeUserMenuButton(env.BOT_TOKEN, chatId);
  const code = generateOtpCode();
  const expiresAt = Date.now() + OTP_TTL_MS;
  await env.DB.prepare(
    `INSERT INTO otp_codes (telegram_id, code, expires_at, attempts)
     VALUES (?, ?, ?, 0)
     ON CONFLICT(telegram_id) DO UPDATE SET
       code = excluded.code,
       expires_at = excluded.expires_at,
       attempts = 0`
  )
    .bind(tid, code, expiresAt)
    .run();

  await telegramApi(env.BOT_TOKEN, "sendMessage", {
    chat_id: chatId,
    parse_mode: "HTML",
    text:
      `🔐 <b>Авторизация в «Учёт зарплаты»</b>\n\n` +
      `Чтобы открыть доступ к приложению, отправьте в этот чат следующий 6-значный код:\n\n` +
      `<code>${code}</code>\n\n` +
      `<i>Код действует 5 минут. Пока код не введён, приложение закрыто.</i>`,
  });

  return jsonResp({ ok: true });
}

// ---------- Main Worker Fetch ----------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    // Статические файлы Mini App
    if (!path.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }

    try {
      if (!env.DB) {
        return jsonResp({ error: "База данных D1 (binding DB) не подключена к Worker." }, 500);
      }
      await ensureSchema(env.DB);

      if (path === "/api/health") {
        return jsonResp({ ok: true, bot_configured: Boolean(env.BOT_TOKEN) });
      }

      if (path === "/api/telegram-webhook" && method === "POST") {
        return handleTelegramWebhook(request, env, url.origin);
      }

      // ---------- Auth & OTP endpoints ----------

      if (path === "/api/auth/status" && method === "GET") {
        if (!env.BOT_TOKEN) {
          return jsonResp({ error: "BOT_TOKEN не настроен в Cloudflare." }, 500);
        }
        const initData = request.headers.get("X-Telegram-Init-Data") || "";
        const tgUser = await verifyTelegramInitData(initData, env.BOT_TOKEN);
        if (!tgUser) {
          return jsonResp({ status: "no_telegram", error: "Откройте приложение внутри Telegram." }, 401);
        }

        const allowed = await resolveAllowedUser(env.DB, env, tgUser);
        if (!allowed) {
          return jsonResp({
            status: "not_allowed",
            user: tgUser,
          });
        }

        const session = await verifySession(env.DB, tgUser.id);
        if (!session) {
          return jsonResp({
            status: "chat_auth_required",
            user: tgUser,
            role: allowed.role,
          });
        }

        return jsonResp({
          status: "authenticated",
          user: tgUser,
          role: allowed.role,
          employee_id: allowed.employee_id || null,
          is_admin: allowed.role === "owner" || allowed.role === "admin",
          is_viewer: allowed.role === "viewer",
          currency: env.CURRENCY || "₽",
        });
      }

      if (path === "/api/auth/request-code" && method === "POST") {
        if (!env.BOT_TOKEN) {
          return jsonResp({ error: "BOT_TOKEN не настроен." }, 500);
        }
        const initData = request.headers.get("X-Telegram-Init-Data") || "";
        const tgUser = await verifyTelegramInitData(initData, env.BOT_TOKEN);
        if (!tgUser) return jsonResp({ error: "Откройте приложение внутри Telegram." }, 401);

        const allowed = await resolveAllowedUser(env.DB, env, tgUser);
        if (!allowed) return jsonResp({ error: "Доступ закрыт." }, 403);

        const code = generateOtpCode();
        const expiresAt = Date.now() + OTP_TTL_MS;

        await env.DB.prepare(
          `INSERT INTO otp_codes (telegram_id, code, expires_at, attempts)
           VALUES (?, ?, ?, 0)
           ON CONFLICT(telegram_id) DO UPDATE SET
             code = excluded.code,
             expires_at = excluded.expires_at,
             attempts = 0`
        )
          .bind(tgUser.id, code, expiresAt)
          .run();

        const sendRes = await telegramApi(env.BOT_TOKEN, "sendMessage", {
          chat_id: tgUser.id,
          parse_mode: "HTML",
          text:
            `🔐 <b>Код для входа в «Учёт зарплаты»:</b>\n\n` +
            `<code>${code}</code>\n\n` +
            `Код действует 5 минут. Никому его не сообщайте.`,
        });

        if (!sendRes.ok) {
          const desc = sendRes.description || "";
          if (desc.toLowerCase().includes("initiate") || sendRes.error_code === 403) {
            return jsonResp(
              {
                error:
                  "Бот не может написать вам первым. Закройте окно, нажмите /start в чате с ботом и снова запросите код.",
              },
              400
            );
          }
          return jsonResp({ error: `Не удалось отправить код в Telegram: ${desc}` }, 502);
        }

        return jsonResp({ sent: true, expires_in_sec: 300 });
      }

      if (path === "/api/auth/verify-code" && method === "POST") {
        if (!env.BOT_TOKEN) return jsonResp({ error: "BOT_TOKEN не настроен." }, 500);
        const initData = request.headers.get("X-Telegram-Init-Data") || "";
        const tgUser = await verifyTelegramInitData(initData, env.BOT_TOKEN);
        if (!tgUser) return jsonResp({ error: "Откройте приложение внутри Telegram." }, 401);

        const allowed = await resolveAllowedUser(env.DB, env, tgUser);
        if (!allowed) return jsonResp({ error: "Доступ закрыт." }, 403);

        const body = await request.json().catch(() => ({}));
        const inputCode = String(body.code || "").replace(/\s+/g, "");
        if (!inputCode) return jsonResp({ error: "Введите 6-значный код." }, 400);

        const otp = await env.DB.prepare("SELECT * FROM otp_codes WHERE telegram_id = ?")
          .bind(tgUser.id)
          .first();

        if (!otp || otp.expires_at < Date.now()) {
          return jsonResp({ error: "Код истёк или не запрашивался. Запросите новый код." }, 400);
        }
        if (otp.attempts >= 5) {
          return jsonResp({ error: "Слишком много неверных попыток. Запросите новый код." }, 429);
        }
        if (otp.code !== inputCode) {
          await env.DB.prepare("UPDATE otp_codes SET attempts = attempts + 1 WHERE telegram_id = ?")
            .bind(tgUser.id)
            .run();
          return jsonResp({ error: "Неверный код. Проверьте сообщение в Telegram." }, 400);
        }

        // Код верный — удаляем OTP и выдаём сессию
        await env.DB.prepare("DELETE FROM otp_codes WHERE telegram_id = ?").bind(tgUser.id).run();
        const token = generateSessionToken();
        const now = Date.now();
        await env.DB.prepare(
          "INSERT INTO sessions (token, telegram_id, username, created_at, expires_at) VALUES (?, ?, ?, ?, ?)"
        )
          .bind(token, tgUser.id, tgUser.username, now, now + SESSION_TTL_MS)
          .run();

        return jsonResp({
          authenticated: true,
          session_token: token,
          role: allowed.role,
          is_admin: allowed.role === "owner" || allowed.role === "admin",
        });
      }

      // ---------- Admin Panel API ----------

      if (path === "/api/admin/users" && method === "GET") {
        const auth = await authenticateApi(request, env, true);
        if (auth.error) return auth.error;

        const { results } = await env.DB.prepare(
          `SELECT
             u.id, u.telegram_id, u.username, u.label, u.role, u.employee_id, u.created_at,
             e.name AS employee_name,
             (SELECT COUNT(*) FROM sessions s WHERE s.telegram_id = u.telegram_id AND s.expires_at > ?) AS active_sessions
           FROM allowed_users u
           LEFT JOIN employees e ON e.id = u.employee_id
           ORDER BY CASE u.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'user' THEN 2 ELSE 3 END, u.id ASC`
        )
          .bind(Date.now())
          .all();

        return jsonResp({ items: results || [] });
      }

      if (path === "/api/admin/users" && method === "POST") {
        const auth = await authenticateApi(request, env, true);
        if (auth.error) return auth.error;

        const body = await request.json().catch(() => ({}));
        const rawTarget = String(body.identifier || "").trim();
        const label = String(body.label || "").trim();
        const role = body.role === "admin" ? "admin" : (body.role === "viewer" ? "viewer" : "user");
        const employeeId = role === "viewer" && body.employee_id ? Number(body.employee_id) : null;

        if (!rawTarget) {
          return jsonResp({ error: "Укажите @username или Telegram ID." }, 400);
        }
        if (role === "viewer" && !employeeId) {
          return jsonResp({ error: "Выберите сотрудника, чей календарь будет видеть этот пользователь." }, 400);
        }

        let telegramId = null;
        let username = "";
        if (/^\d+$/.test(rawTarget)) {
          telegramId = Number(rawTarget);
        } else {
          username = normalizeUsername(rawTarget);
          if (!username || !/^[a-z0-9_]{3,64}$/.test(username)) {
            return jsonResp({ error: "Некорректный @username или числовой ID." }, 400);
          }
        }

        // Проверка на дубль
        const existing = telegramId
          ? await env.DB.prepare("SELECT id FROM allowed_users WHERE telegram_id = ?").bind(telegramId).first()
          : await env.DB.prepare("SELECT id FROM allowed_users WHERE username = ?").bind(username).first();
        if (existing) {
          return jsonResp({ error: "Этот пользователь уже есть в списке доступа." }, 400);
        }

        // Если этот пользователь уже нажимал /start — сразу подтянем его telegram_id / username
        if (!telegramId && username) {
          const prof = await env.DB.prepare("SELECT telegram_id, first_name FROM telegram_profiles WHERE username = ?")
            .bind(username)
            .first();
          if (prof) telegramId = prof.telegram_id;
        }

        const res = await env.DB.prepare(
          "INSERT INTO allowed_users (telegram_id, username, label, role, employee_id) VALUES (?, ?, ?, ?, ?)"
        )
          .bind(telegramId, username, label, role, employeeId)
          .run();

        const created = await env.DB.prepare("SELECT * FROM allowed_users WHERE id = ?")
          .bind(res.meta.last_row_id)
          .first();
        return jsonResp(created, 201);
      }

      const adminUserMatch = path.match(/^\/api\/admin\/users\/(\d+)$/);
      if (adminUserMatch && method === "DELETE") {
        const auth = await authenticateApi(request, env, true);
        if (auth.error) return auth.error;

        const targetId = Number(adminUserMatch[1]);
        const target = await env.DB.prepare("SELECT * FROM allowed_users WHERE id = ?").bind(targetId).first();
        if (!target) return jsonResp({ error: "Пользователь не найден." }, 404);
        if (target.role === "owner") {
          return jsonResp({ error: "Нельзя удалить главного владельца." }, 400);
        }

        await env.DB.prepare("DELETE FROM allowed_users WHERE id = ?").bind(targetId).run();
        if (target.telegram_id) {
          await env.DB.prepare("DELETE FROM sessions WHERE telegram_id = ?").bind(target.telegram_id).run();
          await env.DB.prepare("DELETE FROM otp_codes WHERE telegram_id = ?").bind(target.telegram_id).run();
          await revokeUserMenuButton(env.BOT_TOKEN, target.telegram_id).catch(() => {});
        }
        return jsonResp({ deleted: true });
      }

      if (path === "/api/admin/setup-webhook" && method === "POST") {
        const auth = await authenticateApi(request, env, true);
        if (auth.error) return auth.error;

        const httpsOrigin = url.origin.replace(/^http:\/\//i, "https://");
        const webhookUrl = `${httpsOrigin}/api/telegram-webhook`;
        const whRes = await telegramApi(env.BOT_TOKEN, "setWebhook", { url: webhookUrl });
        // Глобально скрываем кнопку Mini App для неавторизованных пользователей
        const globalMenuRes = await telegramApi(env.BOT_TOKEN, "setChatMenuButton", {
          menu_button: { type: "default" },
        });
        // Персонально включаем кнопку Mini App для текущего авторизованного админа
        const adminMenuRes = await grantUserMenuButton(env.BOT_TOKEN, auth.tgUser.id, httpsOrigin);
        await telegramApi(env.BOT_TOKEN, "setMyCommands", {
          commands: [
            { command: "start", description: "Авторизация и вход в приложение" },
            { command: "myid", description: "Узнать свой Telegram ID" },
            { command: "logout", description: "Выйти из системы" },
          ],
        });
        return jsonResp({
          webhook: whRes,
          menu_button: adminMenuRes,
          global_menu: globalMenuRes,
          url: webhookUrl,
        });
      }

      // Импорт старых данных из Telegram CloudStorage в D1
      if (path === "/api/admin/import-cloud" && method === "POST") {
        const auth = await authenticateApi(request, env, true);
        if (auth.error) return auth.error;

        const body = await request.json().catch(() => ({}));
        const oldEmps = Array.isArray(body.employees) ? body.employees : [];
        const daysByMonth = body.daysByMonth || {};
        const advancesByMonth = body.advancesByMonth || {};
        const payoutsMap = body.payouts || {};

        if (!oldEmps.length) {
          return jsonResp({ error: "В облаке Telegram не найдено сохранённых сотрудников." }, 400);
        }

        const existingEmpsRes = await env.DB.prepare("SELECT id, name FROM employees").all();
        const existingByName = new Map(
          (existingEmpsRes.results || []).map((e) => [String(e.name).trim().toLowerCase(), e.id])
        );

        const idMap = new Map();
        let importedEmps = 0;
        for (const emp of oldEmps) {
          const cleanName = String(emp.name || "").trim();
          if (!cleanName) continue;
          const key = cleanName.toLowerCase();
          if (existingByName.has(key)) {
            idMap.set(Number(emp.id), existingByName.get(key));
          } else {
            const res = await env.DB.prepare(
              "INSERT INTO employees (name, position, daily_rate, note, is_active) VALUES (?, ?, ?, ?, ?)"
            )
              .bind(
                cleanName,
                String(emp.position || "").trim(),
                round2(emp.daily_rate || 0),
                String(emp.note || "").trim(),
                emp.is_active === false ? 0 : 1
              )
              .run();
            const newId = res.meta.last_row_id;
            idMap.set(Number(emp.id), newId);
            existingByName.set(key, newId);
            importedEmps++;
          }
        }

        let importedDays = 0;
        for (const dayMap of Object.values(daysByMonth)) {
          if (!dayMap || typeof dayMap !== "object") continue;
          for (const entry of Object.values(dayMap)) {
            const newEmpId = idMap.get(Number(entry.employee_id));
            if (!newEmpId || !entry.work_date) continue;
            await env.DB.prepare(
              `INSERT INTO daily_entries (employee_id, work_date, worked, daily_rate, description, updated_at)
               VALUES (?, ?, ?, ?, ?, datetime('now'))
               ON CONFLICT(employee_id, work_date) DO UPDATE SET
                 worked = excluded.worked,
                 daily_rate = excluded.daily_rate,
                 description = excluded.description`
            )
              .bind(
                newEmpId,
                String(entry.work_date),
                entry.worked ? 1 : 0,
                round2(entry.daily_rate || 0),
                String(entry.description || "").trim()
              )
              .run();
            importedDays++;
          }
        }

        let importedAdvs = 0;
        for (const advList of Object.values(advancesByMonth)) {
          if (!Array.isArray(advList)) continue;
          for (const a of advList) {
            const newEmpId = idMap.get(Number(a.employee_id));
            const amt = round2(a.amount || 0);
            if (!newEmpId || amt <= 0 || !a.advance_date) continue;
            // Избегаем дублей при повторном нажатии
            const dup = await env.DB.prepare(
              "SELECT id FROM advances WHERE employee_id = ? AND advance_date = ? AND amount = ? AND comment = ? LIMIT 1"
            )
              .bind(newEmpId, String(a.advance_date), amt, String(a.comment || "").trim())
              .first();
            if (!dup) {
              await env.DB.prepare(
                "INSERT INTO advances (employee_id, advance_date, amount, comment) VALUES (?, ?, ?, ?)"
              )
                .bind(newEmpId, String(a.advance_date), amt, String(a.comment || "").trim())
                .run();
              importedAdvs++;
            }
          }
        }

        for (const p of Object.values(payoutsMap)) {
          if (!p || !p.month) continue;
          const newEmpId = idMap.get(Number(p.employee_id));
          if (!newEmpId) continue;
          await env.DB.prepare(
            `INSERT INTO payouts (employee_id, month, paid_at) VALUES (?, ?, ?)
             ON CONFLICT(employee_id, month) DO NOTHING`
          )
            .bind(newEmpId, String(p.month), String(p.paid_at || new Date().toISOString().slice(0, 16)))
            .run();
        }

        return jsonResp({
          imported: true,
          employees: importedEmps,
          days: importedDays,
          advances: importedAdvs,
        });
      }

      // ---------- Read-Only Personal Calendar for Viewer ----------

      if (path === "/api/my-calendar" && method === "GET") {
        const auth = await authenticateApi(request, env, false);
        if (auth.error) return auth.error;

        const empId = Number(auth.allowed.employee_id || 0);
        if (!empId) {
          return jsonResp({ error: "Ваш аккаунт не привязан к карточке сотрудника. Обратитесь к руководителю." }, 400);
        }
        const month = url.searchParams.get("month") || new Date().toISOString().slice(0, 7);
        if (!/^\d{4}-\d{2}$/.test(month)) {
          return jsonResp({ error: "Неверный формат месяца (YYYY-MM)." }, 400);
        }

        const emp = await env.DB.prepare(
          "SELECT id, name, position, daily_rate, overtime_rate, shift_hours FROM employees WHERE id = ?"
        )
          .bind(empId)
          .first();
        if (!emp) {
          return jsonResp({ error: "Карточка сотрудника не найдена." }, 404);
        }
        const shiftHours = round2(emp.shift_hours || 8) || 8;

        const [entriesRes, advRes, allEarnedRow, allAdvRow, payoutRow] = await Promise.all([
          env.DB.prepare(
            `SELECT id, employee_id, work_date, worked, daily_rate, worked_hours, overtime_hours, overtime_rate, description
             FROM daily_entries
             WHERE employee_id = ? AND substr(work_date, 1, 7) = ?
             ORDER BY work_date ASC`
          )
            .bind(empId, month)
            .all(),
          env.DB.prepare(
            `SELECT id, employee_id, advance_date, amount, comment
             FROM advances
             WHERE employee_id = ? AND substr(advance_date, 1, 7) = ?
             ORDER BY advance_date DESC, id DESC`
          )
            .bind(empId, month)
            .all(),
          env.DB.prepare(
            "SELECT COALESCE(SUM(daily_rate + (overtime_hours * overtime_rate)), 0) AS total FROM daily_entries WHERE employee_id = ? AND worked = 1"
          )
            .bind(empId)
            .first(),
          env.DB.prepare(
            "SELECT COALESCE(SUM(amount), 0) AS total FROM advances WHERE employee_id = ?"
          )
            .bind(empId)
            .first(),
          env.DB.prepare("SELECT * FROM payouts WHERE employee_id = ? AND month = ?")
            .bind(empId, month)
            .first(),
        ]);

        const entries = (entriesRes.results || []).map((r) => {
          const worked = Boolean(r.worked);
          const rate = worked ? round2(r.daily_rate) : 0;
          const wHours = worked ? (r.worked_hours && Number(r.worked_hours) > 0 ? round2(r.worked_hours) : shiftHours) : 0;
          const otHours = worked ? round2(r.overtime_hours || 0) : 0;
          const otRate = worked ? round2(r.overtime_rate || 0) : 0;
          const otPay = round2(otHours * otRate);
          return {
            id: r.id,
            work_date: r.work_date,
            worked,
            daily_rate: rate,
            worked_hours: wHours,
            shift_hours: shiftHours,
            overtime_hours: otHours,
            overtime_rate: otRate,
            overtime_pay: otPay,
            earned: round2(rate + otPay),
            description: r.description || "",
          };
        });

        const advances = (advRes.results || []).map((a) => ({
          id: a.id,
          advance_date: a.advance_date,
          amount: round2(a.amount),
          comment: a.comment || "",
        }));

        const worked_days = entries.filter((e) => e.worked).length;
        const off_days = entries.filter((e) => !e.worked).length;
        const overtime_hours_total = round2(entries.reduce((s, e) => s + e.overtime_hours, 0));
        const overtime_pay_total = round2(entries.reduce((s, e) => s + e.overtime_pay, 0));
        const earned_total = round2(entries.reduce((s, e) => s + e.earned, 0));
        const advances_total = round2(advances.reduce((s, a) => s + a.amount, 0));
        const balance = round2(earned_total - advances_total);
        const all_time_balance = round2(
          Number((allEarnedRow && allEarnedRow.total) || 0) - Number((allAdvRow && allAdvRow.total) || 0)
        );

        return jsonResp({
          employee: {
            id: emp.id,
            name: emp.name,
            position: emp.position,
            daily_rate: round2(emp.daily_rate),
            overtime_rate: round2(emp.overtime_rate || 0),
            shift_hours: shiftHours,
          },
          month,
          summary: {
            worked_days,
            off_days,
            overtime_hours_total,
            overtime_pay_total,
            earned_total,
            advances_total,
            balance,
            all_time_balance,
            is_paid: Boolean(payoutRow),
          },
          entries,
          advances,
        });
      }

      // ---------- Protected Payroll API (только для owner / admin / user — НЕ для viewer) ----------

      const auth = await authenticateApi(request, env, false);
      if (auth.error) return auth.error;
      if (auth.allowed.role === "viewer") {
        return jsonResp({ error: "Доступ только для просмотра своего календаря." }, 403);
      }

      // Отправка сгенерированного PDF-отчёта прямо в чат пользователю в Telegram
      if (path === "/api/report/send-pdf" && method === "POST") {
        const body = await request.json().catch(() => ({}));
        const b64 = String(body.pdf_base64 || "").trim();
        const rawFilename = String(body.filename || "report.pdf").replace(/[^a-zA-Z0-9._-]/g, "_");
        const filename = rawFilename.endsWith(".pdf") ? rawFilename : `${rawFilename}.pdf`;
        const caption = String(body.caption || "📄 Отчёт по зарплате").slice(0, 900);

        if (!b64) {
          return jsonResp({ error: "Пустой PDF-файл." }, 400);
        }

        const binStr = atob(b64);
        const bytes = new Uint8Array(binStr.length);
        for (let i = 0; i < binStr.length; i++) {
          bytes[i] = binStr.charCodeAt(i);
        }

        const form = new FormData();
        form.append("chat_id", String(auth.tgUser.id));
        form.append("caption", caption);
        form.append("document", new Blob([bytes], { type: "application/pdf" }), filename);

        const cleanToken = String(env.BOT_TOKEN || "").trim();
        const tgResp = await fetch(`https://api.telegram.org/bot${cleanToken}/sendDocument`, {
          method: "POST",
          body: form,
        });
        const tgData = await tgResp.json().catch(() => ({ ok: false, description: "Invalid Telegram response" }));
        if (!tgData.ok) {
          return jsonResp({ error: `Telegram не смог отправить PDF: ${tgData.description || "ошибка"}` }, 502);
        }
        return jsonResp({ sent: true, filename });
      }

      // Employees
      if (path === "/api/employees" && method === "GET") {
        const { results } = await env.DB.prepare(
          "SELECT id, name, position, daily_rate, overtime_rate, shift_hours, note, is_active, created_at FROM employees ORDER BY name COLLATE NOCASE ASC"
        ).all();
        return jsonResp({ items: results || [] });
      }

      if (path === "/api/employees" && method === "POST") {
        const body = await request.json().catch(() => ({}));
        const name = String(body.name || "").trim();
        if (!name) return jsonResp({ error: "Укажите имя сотрудника." }, 400);
        const dailyRate = round2(body.daily_rate || 0);
        const overtimeRate = round2(body.overtime_rate || 0);
        const shiftHours = body.shift_hours !== undefined && body.shift_hours !== "" ? round2(body.shift_hours) : 8;
        if (dailyRate < 0 || overtimeRate < 0) return jsonResp({ error: "Ставка не может быть отрицательной." }, 400);
        if (shiftHours <= 0) return jsonResp({ error: "Длина смены должна быть больше 0 часов." }, 400);
        const res = await env.DB.prepare(
          "INSERT INTO employees (name, position, daily_rate, overtime_rate, shift_hours, note) VALUES (?, ?, ?, ?, ?, ?)"
        )
          .bind(name, String(body.position || "").trim(), dailyRate, overtimeRate, shiftHours, String(body.note || "").trim())
          .run();
        const created = await env.DB.prepare("SELECT * FROM employees WHERE id = ?")
          .bind(res.meta.last_row_id)
          .first();
        return jsonResp(created, 201);
      }

      const empMatch = path.match(/^\/api\/employees\/(\d+)$/);
      if (empMatch && method === "PUT") {
        const empId = Number(empMatch[1]);
        const existing = await env.DB.prepare("SELECT * FROM employees WHERE id = ?").bind(empId).first();
        if (!existing) return jsonResp({ error: "Сотрудник не найден." }, 404);
        const body = await request.json().catch(() => ({}));
        const name = body.name !== undefined ? String(body.name).trim() : existing.name;
        const pos = body.position !== undefined ? String(body.position).trim() : existing.position;
        const rate = body.daily_rate !== undefined ? round2(body.daily_rate) : existing.daily_rate;
        const otRate = body.overtime_rate !== undefined ? round2(body.overtime_rate) : (existing.overtime_rate || 0);
        const shiftHours = body.shift_hours !== undefined && body.shift_hours !== "" ? round2(body.shift_hours) : (existing.shift_hours || 8);
        const note = body.note !== undefined ? String(body.note).trim() : existing.note;
        await env.DB.prepare(
          "UPDATE employees SET name = ?, position = ?, daily_rate = ?, overtime_rate = ?, shift_hours = ?, note = ? WHERE id = ?"
        )
          .bind(name, pos, rate, otRate, shiftHours > 0 ? shiftHours : 8, note, empId)
          .run();
        const updated = await env.DB.prepare("SELECT * FROM employees WHERE id = ?").bind(empId).first();
        return jsonResp(updated);
      }

      if (empMatch && method === "DELETE") {
        const empId = Number(empMatch[1]);
        await env.DB.batch([
          env.DB.prepare("DELETE FROM daily_entries WHERE employee_id = ?").bind(empId),
          env.DB.prepare("DELETE FROM advances WHERE employee_id = ?").bind(empId),
          env.DB.prepare("DELETE FROM payouts WHERE employee_id = ?").bind(empId),
          env.DB.prepare("DELETE FROM employees WHERE id = ?").bind(empId),
        ]);
        return jsonResp({ deleted: true });
      }

      // Daily sheet (постоянные сотрудники + разовые работники на этот день)
      if (path === "/api/day" && method === "GET") {
        const workDate = url.searchParams.get("date") || new Date().toISOString().slice(0, 10);
        const [empRes, guestRes] = await Promise.all([
          env.DB.prepare(
            `SELECT
               e.id AS employee_id, e.name, e.position, e.daily_rate AS default_rate,
               e.overtime_rate AS default_overtime_rate, e.shift_hours, e.is_active,
               d.id AS entry_id, d.worked, d.daily_rate AS entry_rate, d.worked_hours,
               d.overtime_hours, d.overtime_rate AS entry_overtime_rate, d.description
             FROM employees e
             LEFT JOIN daily_entries d ON d.employee_id = e.id AND d.work_date = ?
             ORDER BY e.name COLLATE NOCASE ASC`
          )
            .bind(workDate)
            .all(),
          env.DB.prepare(
            `SELECT id, work_date, name, daily_rate, description, is_paid
             FROM guest_entries
             WHERE work_date = ?
             ORDER BY id ASC`
          )
            .bind(workDate)
            .all(),
        ]);

        let worked_count = 0;
        let off_count = 0;
        let unmarked_count = 0;
        let day_total = 0;

        const items = (empRes.results || []).map((r) => {
          const hasEntry = r.entry_id !== null && r.entry_id !== undefined;
          const defOtRate = round2(r.default_overtime_rate || 0);
          const shiftHours = round2(r.shift_hours || 8) || 8;
          if (!hasEntry) {
            unmarked_count++;
            return {
              employee_id: r.employee_id,
              name: r.name,
              position: r.position,
              default_rate: round2(r.default_rate),
              default_overtime_rate: defOtRate,
              shift_hours: shiftHours,
              status: "unmarked",
              worked: null,
              daily_rate: round2(r.default_rate),
              worked_hours: shiftHours,
              overtime_hours: 0,
              overtime_rate: defOtRate,
              overtime_pay: 0,
              earned: 0,
              description: "",
            };
          }
          if (r.worked) {
            worked_count++;
            const rate = round2(r.entry_rate);
            const workedHours = r.worked_hours && Number(r.worked_hours) > 0 ? round2(r.worked_hours) : shiftHours;
            const otHours = round2(r.overtime_hours || 0);
            const otRate = round2(r.entry_overtime_rate || 0);
            const otPay = round2(otHours * otRate);
            const earned = round2(rate + otPay);
            day_total += earned;
            return {
              employee_id: r.employee_id,
              name: r.name,
              position: r.position,
              default_rate: round2(r.default_rate),
              default_overtime_rate: defOtRate,
              shift_hours: shiftHours,
              status: "worked",
              worked: true,
              daily_rate: rate,
              worked_hours: workedHours,
              overtime_hours: otHours,
              overtime_rate: otRate || defOtRate,
              overtime_pay: otPay,
              earned,
              description: r.description || "",
            };
          }
          off_count++;
          return {
            employee_id: r.employee_id,
            name: r.name,
            position: r.position,
            default_rate: round2(r.default_rate),
            default_overtime_rate: defOtRate,
            shift_hours: shiftHours,
            status: "off",
            worked: false,
            daily_rate: 0,
            worked_hours: 0,
            overtime_hours: 0,
            overtime_rate: defOtRate,
            overtime_pay: 0,
            earned: 0,
            description: r.description || "",
          };
        });

        const guests = (guestRes.results || []).map((g) => {
          const rate = round2(g.daily_rate);
          day_total += rate;
          worked_count++;
          return {
            id: g.id,
            work_date: g.work_date,
            name: g.name,
            daily_rate: rate,
            description: g.description || "",
            is_paid: Boolean(g.is_paid),
          };
        });

        return jsonResp({
          date: workDate,
          summary: {
            worked_count,
            off_count,
            unmarked_count,
            guests_count: guests.length,
            day_total: round2(day_total),
          },
          items,
          guests,
        });
      }

      // Guest (one-off) worker endpoints — не попадают в таблицу employees!
      if (path === "/api/guests" && method === "POST") {
        const body = await request.json().catch(() => ({}));
        const name = String(body.name || "").trim();
        const workDate = String(body.work_date || "").trim();
        const rate = round2(body.daily_rate || 0);
        const desc = String(body.description || "").trim();
        const isPaid = body.is_paid ? 1 : 0;
        if (!name || !/^\d{4}-\d{2}-\d{2}$/.test(workDate)) {
          return jsonResp({ error: "Укажите имя и дату." }, 400);
        }
        if (rate < 0) return jsonResp({ error: "Ставка не может быть отрицательной." }, 400);
        const res = await env.DB.prepare(
          "INSERT INTO guest_entries (work_date, name, daily_rate, description, is_paid) VALUES (?, ?, ?, ?, ?)"
        )
          .bind(workDate, name, rate, desc, isPaid)
          .run();
        return jsonResp({ id: res.meta.last_row_id, work_date: workDate, name, daily_rate: rate, description: desc, is_paid: Boolean(isPaid) }, 201);
      }

      const guestMatch = path.match(/^\/api\/guests\/(\d+)$/);
      if (guestMatch && method === "PUT") {
        const gid = Number(guestMatch[1]);
        const existing = await env.DB.prepare("SELECT * FROM guest_entries WHERE id = ?").bind(gid).first();
        if (!existing) return jsonResp({ error: "Запись не найдена." }, 404);
        const body = await request.json().catch(() => ({}));
        const name = body.name !== undefined ? String(body.name).trim() : existing.name;
        const rate = body.daily_rate !== undefined ? round2(body.daily_rate) : existing.daily_rate;
        const desc = body.description !== undefined ? String(body.description).trim() : existing.description;
        const isPaid = body.is_paid !== undefined ? (body.is_paid ? 1 : 0) : existing.is_paid;
        await env.DB.prepare(
          "UPDATE guest_entries SET name = ?, daily_rate = ?, description = ?, is_paid = ? WHERE id = ?"
        )
          .bind(name, rate, desc, isPaid, gid)
          .run();
        return jsonResp({ id: gid, name, daily_rate: rate, description: desc, is_paid: Boolean(isPaid) });
      }

      if (guestMatch && method === "DELETE") {
        const gid = Number(guestMatch[1]);
        await env.DB.prepare("DELETE FROM guest_entries WHERE id = ?").bind(gid).run();
        return jsonResp({ deleted: true });
      }

      if (path === "/api/day" && method === "PUT") {
        const body = await request.json().catch(() => ({}));
        const empId = Number(body.employee_id);
        const workDate = String(body.work_date || "").trim();
        if (!empId || !/^\d{4}-\d{2}-\d{2}$/.test(workDate)) {
          return jsonResp({ error: "Укажите сотрудника и дату YYYY-MM-DD." }, 400);
        }
        const emp = await env.DB.prepare("SELECT * FROM employees WHERE id = ?").bind(empId).first();
        if (!emp) return jsonResp({ error: "Сотрудник не найден." }, 404);

        const worked = Boolean(body.worked);
        const shiftHours = round2(emp.shift_hours || 8) || 8;
        const workedHours = worked
          ? Math.max(0, round2(body.worked_hours !== null && body.worked_hours !== undefined && body.worked_hours !== "" ? body.worked_hours : shiftHours))
          : 0;
        const rate = worked
          ? round2(body.daily_rate !== null && body.daily_rate !== undefined && body.daily_rate !== "" ? body.daily_rate : emp.daily_rate)
          : 0;
        const otHours = worked ? Math.max(0, round2(body.overtime_hours || 0)) : 0;
        const otRate = worked
          ? Math.max(0, round2(body.overtime_rate !== null && body.overtime_rate !== undefined && body.overtime_rate !== "" ? body.overtime_rate : (emp.overtime_rate || 0)))
          : 0;
        const desc = String(body.description || "").trim();

        await env.DB.prepare(
          `INSERT INTO daily_entries (employee_id, work_date, worked, daily_rate, worked_hours, overtime_hours, overtime_rate, description, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
           ON CONFLICT(employee_id, work_date) DO UPDATE SET
             worked = excluded.worked,
             daily_rate = excluded.daily_rate,
             worked_hours = excluded.worked_hours,
             overtime_hours = excluded.overtime_hours,
             overtime_rate = excluded.overtime_rate,
             description = excluded.description,
             updated_at = excluded.updated_at`
        )
          .bind(empId, workDate, worked ? 1 : 0, rate, workedHours, otHours, otRate, desc)
          .run();

        return jsonResp({
          ok: true,
          employee_id: empId,
          work_date: workDate,
          worked,
          daily_rate: rate,
          worked_hours: workedHours,
          overtime_hours: otHours,
          overtime_rate: otRate,
          overtime_pay: round2(otHours * otRate),
          description: desc,
        });
      }

      if (path === "/api/day" && method === "DELETE") {
        const empId = Number(url.searchParams.get("employee_id"));
        const workDate = url.searchParams.get("date") || "";
        await env.DB.prepare("DELETE FROM daily_entries WHERE employee_id = ? AND work_date = ?")
          .bind(empId, workDate)
          .run();
        return jsonResp({ deleted: true });
      }

      // Календарь конкретного сотрудника за месяц YYYY-MM
      if (path === "/api/employee-month" && method === "GET") {
        const empId = Number(url.searchParams.get("employee_id"));
        const month = url.searchParams.get("month") || new Date().toISOString().slice(0, 7);
        if (!empId || !/^\d{4}-\d{2}$/.test(month)) {
          return jsonResp({ error: "Укажите employee_id и month (YYYY-MM)." }, 400);
        }
        const emp = await env.DB.prepare(
          "SELECT id, name, position, daily_rate, overtime_rate, shift_hours FROM employees WHERE id = ?"
        )
          .bind(empId)
          .first();
        if (!emp) return jsonResp({ error: "Сотрудник не найден." }, 404);
        const shiftHours = round2(emp.shift_hours || 8) || 8;

        const [entriesRes, advRes] = await Promise.all([
          env.DB.prepare(
            `SELECT id, employee_id, work_date, worked, daily_rate, worked_hours, overtime_hours, overtime_rate, description
             FROM daily_entries
             WHERE employee_id = ? AND substr(work_date, 1, 7) = ?
             ORDER BY work_date ASC`
          )
            .bind(empId, month)
            .all(),
          env.DB.prepare(
            `SELECT id, employee_id, advance_date, amount, comment
             FROM advances
             WHERE employee_id = ? AND substr(advance_date, 1, 7) = ?
             ORDER BY advance_date DESC, id DESC`
          )
            .bind(empId, month)
            .all(),
        ]);

        const entries = (entriesRes.results || []).map((r) => {
          const worked = Boolean(r.worked);
          const rate = worked ? round2(r.daily_rate) : 0;
          const wHours = worked ? (r.worked_hours && Number(r.worked_hours) > 0 ? round2(r.worked_hours) : shiftHours) : 0;
          const otHours = worked ? round2(r.overtime_hours || 0) : 0;
          const otRate = worked ? round2(r.overtime_rate || 0) : 0;
          const otPay = round2(otHours * otRate);
          return {
            id: r.id,
            employee_id: r.employee_id,
            work_date: r.work_date,
            worked,
            daily_rate: rate,
            worked_hours: wHours,
            overtime_hours: otHours,
            overtime_rate: otRate,
            overtime_pay: otPay,
            earned: round2(rate + otPay),
            description: r.description || "",
          };
        });

        const advances = (advRes.results || []).map((a) => ({
          id: a.id,
          employee_id: a.employee_id,
          advance_date: a.advance_date,
          amount: round2(a.amount),
          comment: a.comment || "",
        }));

        const worked_days = entries.filter((e) => e.worked).length;
        const off_days = entries.filter((e) => !e.worked).length;
        const earned_total = round2(entries.reduce((s, e) => s + e.earned, 0));
        const advances_total = round2(advances.reduce((s, a) => s + a.amount, 0));
        const balance = round2(earned_total - advances_total);

        return jsonResp({
          employee: {
            id: emp.id,
            name: emp.name,
            position: emp.position,
            daily_rate: round2(emp.daily_rate),
            overtime_rate: round2(emp.overtime_rate || 0),
            shift_hours: shiftHours,
          },
          month,
          summary: { worked_days, off_days, earned_total, advances_total, balance },
          entries,
          advances,
        });
      }

      // Advances
      if (path === "/api/advances" && method === "GET") {
        const month = url.searchParams.get("month") || "";
        const empId = url.searchParams.get("employee_id") || "";
        const clauses = [];
        const binds = [];
        if (month) {
          clauses.push("substr(a.advance_date, 1, 7) = ?");
          binds.push(month);
        }
        if (empId && /^\d+$/.test(empId)) {
          clauses.push("a.employee_id = ?");
          binds.push(Number(empId));
        }
        const whereSql = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
        const { results } = await env.DB.prepare(
          `SELECT a.id, a.employee_id, e.name AS employee_name, a.advance_date, a.amount, a.comment
           FROM advances a
           JOIN employees e ON e.id = a.employee_id
           ${whereSql}
           ORDER BY a.advance_date DESC, a.id DESC`
        )
          .bind(...binds)
          .all();
        return jsonResp({ items: results || [] });
      }

      if (path === "/api/advances" && method === "POST") {
        const body = await request.json().catch(() => ({}));
        const empId = Number(body.employee_id);
        const amount = round2(body.amount);
        const advDate = String(body.advance_date || new Date().toISOString().slice(0, 10));
        const comment = String(body.comment || "").trim();
        if (!empId || amount <= 0) return jsonResp({ error: "Укажите сотрудника и сумму аванса больше 0." }, 400);

        const res = await env.DB.prepare(
          "INSERT INTO advances (employee_id, advance_date, amount, comment) VALUES (?, ?, ?, ?)"
        )
          .bind(empId, advDate, amount, comment)
          .run();
        return jsonResp({ id: res.meta.last_row_id, employee_id: empId, advance_date: advDate, amount, comment }, 201);
      }

      const advMatch = path.match(/^\/api\/advances\/(\d+)$/);
      if (advMatch && method === "PUT") {
        const advId = Number(advMatch[1]);
        const body = await request.json().catch(() => ({}));
        const amount = round2(body.amount);
        if (amount <= 0) return jsonResp({ error: "Сумма аванса должна быть больше 0." }, 400);
        await env.DB.prepare(
          "UPDATE advances SET employee_id = ?, advance_date = ?, amount = ?, comment = ? WHERE id = ?"
        )
          .bind(Number(body.employee_id), String(body.advance_date), amount, String(body.comment || "").trim(), advId)
          .run();
        return jsonResp({ ok: true });
      }

      if (advMatch && method === "DELETE") {
        const advId = Number(advMatch[1]);
        await env.DB.prepare("DELETE FROM advances WHERE id = ?").bind(advId).run();
        return jsonResp({ deleted: true });
      }

      // Payroll summary
      if (path === "/api/payroll" && method === "GET") {
        const month = url.searchParams.get("month") || new Date().toISOString().slice(0, 7);
        const [empsRes, entriesRes, advsRes, allEarnedRes, allAdvRes, payoutsRes, guestsRes] = await Promise.all([
          env.DB.prepare("SELECT id, name, position, daily_rate, overtime_rate, shift_hours, is_active FROM employees ORDER BY name COLLATE NOCASE ASC").all(),
          env.DB.prepare(
            "SELECT id, employee_id, work_date, worked, daily_rate, worked_hours, overtime_hours, overtime_rate, description FROM daily_entries WHERE substr(work_date, 1, 7) = ? ORDER BY work_date DESC"
          )
            .bind(month)
            .all(),
          env.DB.prepare(
            "SELECT id, employee_id, advance_date, amount, comment FROM advances WHERE substr(advance_date, 1, 7) = ? ORDER BY advance_date DESC, id DESC"
          )
            .bind(month)
            .all(),
          env.DB.prepare("SELECT employee_id, COALESCE(SUM(daily_rate + (overtime_hours * overtime_rate)), 0) AS total FROM daily_entries WHERE worked = 1 GROUP BY employee_id").all(),
          env.DB.prepare("SELECT employee_id, COALESCE(SUM(amount), 0) AS total FROM advances GROUP BY employee_id").all(),
          env.DB.prepare("SELECT * FROM payouts WHERE month = ?").bind(month).all(),
          env.DB.prepare(
            "SELECT id, work_date, name, daily_rate, description, is_paid FROM guest_entries WHERE substr(work_date, 1, 7) = ? ORDER BY work_date DESC, id DESC"
          )
            .bind(month)
            .all(),
        ]);

        const empShiftById = Object.fromEntries(
          (empsRes.results || []).map((e) => [e.id, round2(e.shift_hours || 8) || 8])
        );
        const entriesByEmp = {};
        for (const r of entriesRes.results || []) {
          const worked = Boolean(r.worked);
          const shiftH = empShiftById[r.employee_id] || 8;
          const workedHours = worked ? (r.worked_hours && Number(r.worked_hours) > 0 ? round2(r.worked_hours) : shiftH) : 0;
          const otHours = worked ? round2(r.overtime_hours || 0) : 0;
          const otRate = worked ? round2(r.overtime_rate || 0) : 0;
          const otPay = round2(otHours * otRate);
          const basePay = worked ? round2(r.daily_rate) : 0;
          const item = {
            ...r,
            worked,
            worked_hours: workedHours,
            shift_hours: shiftH,
            overtime_hours: otHours,
            overtime_rate: otRate,
            overtime_pay: otPay,
            earned: round2(basePay + otPay),
          };
          (entriesByEmp[r.employee_id] ||= []).push(item);
        }
        const advByEmp = {};
        for (const r of advsRes.results || []) {
          (advByEmp[r.employee_id] ||= []).push(r);
        }
        const allEarned = Object.fromEntries((allEarnedRes.results || []).map((r) => [r.employee_id, Number(r.total)]));
        const allAdv = Object.fromEntries((allAdvRes.results || []).map((r) => [r.employee_id, Number(r.total)]));
        const payoutsByEmp = Object.fromEntries((payoutsRes.results || []).map((r) => [r.employee_id, r]));

        let sumEarned = 0;
        let sumAdv = 0;
        let sumBal = 0;
        let sumDays = 0;
        let paidCount = 0;

        const items = (empsRes.results || []).map((emp) => {
          const entries = entriesByEmp[emp.id] || [];
          const advances = advByEmp[emp.id] || [];
          const worked_days = entries.filter((e) => e.worked).length;
          const off_days = entries.filter((e) => !e.worked).length;
          const overtime_hours_total = round2(entries.reduce((s, e) => s + (e.overtime_hours || 0), 0));
          const overtime_pay_total = round2(entries.reduce((s, e) => s + (e.overtime_pay || 0), 0));
          const earned_total = round2(entries.reduce((s, e) => s + e.earned, 0));
          const advances_total = round2(advances.reduce((s, a) => s + Number(a.amount || 0), 0));
          const balance = round2(earned_total - advances_total);
          const all_time_balance = round2((allEarned[emp.id] || 0) - (allAdv[emp.id] || 0));
          const payout = payoutsByEmp[emp.id] || null;
          const is_paid = Boolean(payout);

          sumEarned += earned_total;
          sumAdv += advances_total;
          sumBal += balance;
          sumDays += worked_days;
          if (is_paid) paidCount++;

          return {
            employee_id: emp.id,
            name: emp.name,
            position: emp.position,
            daily_rate: round2(emp.daily_rate),
            overtime_rate: round2(emp.overtime_rate || 0),
            shift_hours: round2(emp.shift_hours || 8) || 8,
            worked_days,
            off_days,
            overtime_hours_total,
            overtime_pay_total,
            earned_total,
            advances_total,
            balance,
            all_time_balance,
            entries,
            advances,
            is_paid,
            payout,
          };
        });

        const guests = (guestsRes.results || []).map((g) => ({
          id: g.id,
          work_date: g.work_date,
          name: g.name,
          daily_rate: round2(g.daily_rate),
          description: g.description || "",
          is_paid: Boolean(g.is_paid),
        }));
        const guests_total = round2(guests.reduce((s, g) => s + g.daily_rate, 0));

        return jsonResp({
          month,
          totals: {
            employees_count: items.length,
            paid_count: paidCount,
            worked_days: sumDays,
            earned_total: round2(sumEarned),
            advances_total: round2(sumAdv),
            balance_total: round2(sumBal),
            guests_count: guests.length,
            guests_total,
          },
          items,
          guests,
        });
      }

      if (path === "/api/payouts" && method === "POST") {
        const body = await request.json().catch(() => ({}));
        const empId = Number(body.employee_id);
        const month = String(body.month || "").trim();
        const paid = Boolean(body.paid);
        if (!empId || !/^\d{4}-\d{2}$/.test(month)) {
          return jsonResp({ error: "Укажите employee_id и month (YYYY-MM)." }, 400);
        }
        if (!paid) {
          await env.DB.prepare("DELETE FROM payouts WHERE employee_id = ? AND month = ?")
            .bind(empId, month)
            .run();
          return jsonResp({ is_paid: false });
        }
        const paidAt = new Date().toISOString().slice(0, 16).replace("T", " ");
        await env.DB.prepare(
          `INSERT INTO payouts (employee_id, month, paid_at) VALUES (?, ?, ?)
           ON CONFLICT(employee_id, month) DO UPDATE SET paid_at = excluded.paid_at`
        )
          .bind(empId, month, paidAt)
          .run();
        return jsonResp({ is_paid: true, paid_at: paidAt });
      }

      return jsonResp({ error: "Маршрут не найден." }, 404);
    } catch (err) {
      return jsonResp({ error: String(err && err.message ? err.message : err) }, 500);
    }
  },
};
