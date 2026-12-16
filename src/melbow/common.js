/**
 * Workers port of melbow's common.js.
 *
 * Upstream melbow stores memory and per-user config in JSON files:
 *   ./memfiles/<userId>.json
 *   ./userconf/<userId>.json
 *
 * Cloudflare Workers have no writable filesystem, so the same data lives in
 * the Durable Object's SQLite database instead.
 */

const DEFAULT_USERCONF = {
  fastmodel: 0,
  waitmsgs: 1,
  authorizedusers: "",
  joinedmem: ""
};

// Melbow 1.2 added these columns. Older Durable Objects already have a
// userconf table, so add them lazily when the object wakes up.
const migratedStorage = new WeakSet();
const migratedMemoryStorage = new WeakSet();

function migrateMemory(storage) {
  if (migratedMemoryStorage.has(storage)) return;

  try {
    storage.sql.exec("ALTER TABLE memory ADD COLUMN persona_key TEXT");
  } catch {
    // The column already exists (or the table was just created with it).
  }

  migratedMemoryStorage.add(storage);
}

function migrateUserConf(storage) {
  if (migratedStorage.has(storage)) return;

  for (const [column, definition] of [
    ["authorizedusers", "TEXT NOT NULL DEFAULT ''"],
    ["joinedmem", "TEXT NOT NULL DEFAULT ''"]
  ]) {
    try {
      storage.sql.exec(`ALTER TABLE userconf ADD COLUMN ${column} ${definition}`);
    } catch {
      // The column already exists (or the table was just created with it).
    }
  }

  migratedStorage.add(storage);
}

export function ensureSchema(storage) {
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS memory (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      persona_key TEXT
    )
  `);
  storage.sql.exec(`
    CREATE INDEX IF NOT EXISTS memory_user_id
      ON memory (user_id, id)
  `);
  migrateMemory(storage);
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS userconf (
      user_id TEXT PRIMARY KEY,
      fastmodel INTEGER NOT NULL DEFAULT 0,
      waitmsgs INTEGER NOT NULL DEFAULT 1,
      authorizedusers TEXT NOT NULL DEFAULT '',
      joinedmem TEXT NOT NULL DEFAULT ''
    )
  `);
  migrateUserConf(storage);
}

export function status(type, message) {
  console.log(`[${String(type).toUpperCase()}] ${message}`);
}

/**
 * Melbow 1.2's /cancelrequest support. Each in-flight AI call gets an
 * AbortController keyed by user; concurrent calls from the same user share
 * it, and cancelling aborts all of them.
 */
const controllers = new Map();

export function getController(userId) {
  let entry = controllers.get(userId);

  if (!entry || entry.controller.signal.aborted) {
    entry = { controller: new AbortController(), count: 0 };
    controllers.set(userId, entry);
  }

  entry.count += 1;
  return entry.controller;
}

export function releaseController(userId, controller) {
  const entry = controllers.get(userId);
  if (!entry || entry.controller !== controller) return;

  entry.count -= 1;
  if (entry.count <= 0) {
    controllers.delete(userId);
  }
}

export function cancelRequest(userId) {
  const entry = controllers.get(userId);
  if (!entry) {
    return "No request to abort.";
  }

  entry.controller.abort();
  controllers.delete(userId);
  status("ai", `AI call aborted by user ${userId}.`);
  return "Request aborted successfully.";
}

export function ensureUserConf(storage, userId) {
  ensureSchema(storage);
  storage.sql.exec(
    `INSERT INTO userconf (user_id, fastmodel, waitmsgs, authorizedusers, joinedmem)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO NOTHING`,
    userId,
    DEFAULT_USERCONF.fastmodel,
    DEFAULT_USERCONF.waitmsgs,
    DEFAULT_USERCONF.authorizedusers,
    DEFAULT_USERCONF.joinedmem
  );
}

export function hasUserConf(storage, userId) {
  ensureSchema(storage);
  return (
    storage.sql
      .exec("SELECT 1 AS present FROM userconf WHERE user_id = ?", userId)
      .toArray().length > 0
  );
}

function parseIdList(value) {
  return String(value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function getUserConf(storage, userId) {
  ensureUserConf(storage, userId);
  const row = storage.sql
    .exec(
      "SELECT fastmodel, waitmsgs, authorizedusers, joinedmem FROM userconf WHERE user_id = ?",
      userId
    )
    .toArray()[0];

  return {
    fastmodel: Boolean(row?.fastmodel),
    waitmsgs: row ? Boolean(row.waitmsgs) : true,
    authorizedusers: row?.authorizedusers ?? "",
    joinedmem: row?.joinedmem ?? ""
  };
}

export function userConf(storage, userId, option, value, mode = "set") {
  const allowed = new Set([
    "fastmodel",
    "waitmsgs",
    "authorizedusers",
    "joinedmem"
  ]);
  if (!allowed.has(option)) {
    throw new Error(`Unknown user config option: ${option}`);
  }

  ensureUserConf(storage, userId);

  if (mode === "join" || mode === "unjoin") {
    const target = String(value ?? "").trim();
    const current = parseIdList(getUserConf(storage, userId).authorizedusers);
    const next = mode === "join"
      ? current.includes(target)
        ? current
        : [...current, target]
      : current.filter((id) => id !== target);

    storage.sql.exec(
      "UPDATE userconf SET authorizedusers = ? WHERE user_id = ?",
      next.join(", "),
      userId
    );
    status(
      "filesystem",
      `Wrote authorizedusers=${next.join(", ")} to userconf for ${userId}.`
    );
    return;
  }

  const encoded =
    option === "authorizedusers" || option === "joinedmem"
      ? String(value ?? "")
      : value
        ? 1
        : 0;

  storage.sql.exec(
    `UPDATE userconf SET ${option} = ? WHERE user_id = ?`,
    encoded,
    userId
  );
  status("filesystem", `Wrote ${option}=${encoded} to userconf for ${userId}.`);
}

export function clearMemory(storage, userId, persona, personaKey = null) {
  ensureSchema(storage);
  storage.sql.exec("DELETE FROM memory WHERE user_id = ?", userId);
  storage.sql.exec(
    "INSERT INTO memory (user_id, role, content, created_at, persona_key) VALUES (?, 'system', ?, ?, ?)",
    userId,
    persona,
    Date.now(),
    personaKey
  );
  ensureUserConf(storage, userId);
  status("filesystem", `Cleared memory file for ${userId} and set the system prompt.`);
}

export function addMemory(storage, userId, role, content) {
  ensureSchema(storage);
  storage.sql.exec(
    "INSERT INTO memory (user_id, role, content, created_at) VALUES (?, ?, ?, ?)",
    userId,
    role,
    content,
    Date.now()
  );
  status("filesystem", `Added ${role} message to memory for ${userId}.`);
}

function sharedPrefixLength(a, b) {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a[i] === b[i]) i += 1;
  return i;
}

/**
 * Figure out which configured persona a stored system prompt belongs to.
 * New rows carry persona_key; rows written before that column existed are
 * matched to the preset they share the longest prefix with, so editing a
 * persona's text still refreshes the right user's prompt instead of resetting
 * everyone to the default.
 */
function resolvePersonaKey(storedKey, content, personas) {
  if (storedKey && Object.prototype.hasOwnProperty.call(personas, storedKey)) {
    return storedKey;
  }

  let bestKey = null;
  let bestLength = 0;

  for (const [key, text] of Object.entries(personas)) {
    const length = sharedPrefixLength(content, text);
    if (length > bestLength) {
      bestLength = length;
      bestKey = key;
    }
  }

  return bestLength >= 16 ? bestKey : null;
}

/**
 * Loads a user's memory and keeps the stored system prompt in sync with the
 * current persona text. The prompt is seeded once, so without this refresh a
 * config change (like tightening the emoji rule) would only affect new users.
 */
export function readMemory(storage, userId, personas, defaultKey) {
  ensureSchema(storage);
  let rows = storage.sql
    .exec(
      "SELECT id, role, content, persona_key FROM memory WHERE user_id = ? ORDER BY id ASC",
      userId
    )
    .toArray();

  if (rows.length === 0) {
    const key = defaultKey ?? Object.keys(personas)[0] ?? null;
    const persona = (key && personas[key]) || "";
    clearMemory(storage, userId, persona, key);
    rows = [{ id: null, role: "system", content: persona, persona_key: key }];
  }

  const first = rows[0];
  if (first?.role === "system") {
    const key = resolvePersonaKey(first.persona_key, first.content, personas);
    const current = key ? personas[key] : null;

    if (current != null && (current !== first.content || key !== first.persona_key)) {
      if (first.id != null) {
        storage.sql.exec(
          "UPDATE memory SET content = ?, persona_key = ? WHERE id = ?",
          current,
          key,
          first.id
        );
        status("filesystem", `Refreshed system prompt for ${userId} to ${key}.`);
      }

      first.content = current;
      first.persona_key = key;
    }
  }

  return rows.map((row) => ({ role: row.role, content: row.content }));
}

function endpointUrl(endpoint) {
  return String(endpoint ?? "").trim().replace(/\/+$/, "");
}

function tokenFor(env, fallback) {
  if (fallback) {
    return env.MELBOW_AI_TOKEN_FALLBACK || env.MELBOW_AI_TOKEN || env.GROQ_API_KEY || "";
  }
  return env.MELBOW_AI_TOKEN || env.GROQ_API_KEY || "";
}

async function requestCompletion({ config, env, model, messages, useFallback, signal }) {
  const endpoint = endpointUrl(
    useFallback ? config.endpointFallback : config.endpoint
  );

  if (!endpoint) {
    throw new Error("No AI endpoint configured.");
  }

  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    config.requestTimeoutMs ?? 30000
  );

  // Chain the caller's cancel signal (melbow 1.2) into the timeout signal.
  const onCancel = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener("abort", onCancel, { once: true });
    }
  }

  const body = {
    model,
    messages
  };
  if (config.maxCompletionTokens) {
    body.max_completion_tokens = config.maxCompletionTokens;
  }

  try {
    const response = await fetch(`${endpoint}/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${tokenFor(env, useFallback)}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
    });

    if (!response.ok) {
      throw new Error(`AI returned ${response.status}: ${await response.text()}`);
    }

    return await response.json();
  } finally {
    clearTimeout(timeout);
    if (signal) {
      signal.removeEventListener("abort", onCancel);
    }
  }
}

function extractContent(result) {
  const content = result?.choices?.[0]?.message?.content;

  if (typeof content === "string") {
    return content.trim();
  }

  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : part?.text ?? ""))
      .join("")
      .trim();
  }

  return "";
}

function failureMessage(error) {
  const detail = String(error?.message ?? error ?? "unknown error");
  return `The AI server did not respond in time.
This is likely because of a prompt or memory file that is too large, but could also be due to an AI server outage.
Use /clearmemory and try again.

${detail.slice(0, 1000)}`;
}

/**
 * Workers port of melbow's callAPI().
 *
 * Loads the user's whole memory (melbow is per-user, not per-channel), appends
 * the new prompt, calls the primary endpoint, then the fallback endpoint if one
 * is configured, then the fast model on the fallback endpoint (melbow 1.1),
 * and only persists the exchange when a response arrives.
 *
 * Melbow 1.2 adds /joinmem: if the user has joined another user's memory file
 * and that user authorized them, the joined file is read and written instead.
 * It also accepts a cancel signal from /cancelrequest.
 */
export async function callAPI({
  storage,
  userId,
  model,
  message,
  config,
  env,
  signal
}) {
  const personas = config.personas ?? {};
  const defaultKey = config.defaultPersona ?? Object.keys(personas)[0];
  let realUserId = userId;
  const userconf = getUserConf(storage, userId);

  if (userconf.joinedmem) {
    const target = String(userconf.joinedmem).trim();

    if (!hasUserConf(storage, target)) {
      status(
        "ai",
        `User ${userId} is trying to join ${target}'s memory file, but that user does not exist.`
      );
      return "You are trying to join a user's memory file that does not exist. Please ask them to authorize you first using /authorize.";
    }

    const targetConf = getUserConf(storage, target);
    const authorized = parseIdList(targetConf.authorizedusers).includes(
      String(userId)
    );

    if (!authorized) {
      status(
        "ai",
        `User ${userId} is trying to join ${target}'s memory file without authorization.`
      );
      return "You are not authorized to join this user's memory file. Please ask them to authorize you first using /authorize.";
    }

    realUserId = target;
    status("ai", `User ${userId} is joined to ${realUserId}'s memory file.`);
  }

  const history = readMemory(storage, realUserId, personas, defaultKey);
  const messages = [...history, { role: "user", content: message }];

  status("ai", `Called AI as ${realUserId} using ${model}: ${message}`);

  if (signal?.aborted) {
    return "The AI call was aborted by the user.";
  }

  let result;
  try {
    result = await requestCompletion({
      config,
      env,
      model,
      messages,
      useFallback: false,
      signal
    });
  } catch (primaryError) {
    if (signal?.aborted) {
      status("ai", "AI call aborted by user.");
      return "The AI call was aborted by the user.";
    }

    if (endpointUrl(config.endpointFallback)) {
      status(
        "ai",
        `AI server failed to respond. (${primaryError?.message ?? primaryError}) Attempting fallback endpoint...`
      );
      try {
        result = await requestCompletion({
          config,
          env,
          model,
          messages,
          useFallback: true,
          signal
        });
      } catch (fallbackError) {
        if (signal?.aborted) {
          status("ai", "AI call aborted by user.");
          return "The AI call was aborted by the user.";
        }

        status("ai", "Fallback AI server failed to respond. Attempting fast model...");
        try {
          result = await requestCompletion({
            config,
            env,
            model: config.fastModel || model,
            messages,
            useFallback: true,
            signal
          });
        } catch (fastError) {
          if (signal?.aborted) {
            status("ai", "AI call aborted by user.");
            return "The AI call was aborted by the user.";
          }

          status("ai", "Fast model failed to respond. No more fallbacks available.");
          return failureMessage(fastError);
        }
      }
    } else {
      status("ai", "AI server failed to respond. No fallback endpoint set.");
      return failureMessage(primaryError);
    }
  }

  const answer = extractContent(result);
  if (!answer) {
    return "The AI did not return any text. Use /clearmemory and try again.";
  }

  addMemory(storage, realUserId, "user", message);
  addMemory(storage, realUserId, "assistant", answer);
  status("ai", `Successful response: ${answer}`);

  return answer;
}
