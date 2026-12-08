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

const DEFAULT_USERCONF = { fastmodel: 0, waitmsgs: 1 };

export function ensureSchema(storage) {
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS memory (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `);
  storage.sql.exec(`
    CREATE INDEX IF NOT EXISTS memory_user_id
      ON memory (user_id, id)
  `);
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS userconf (
      user_id TEXT PRIMARY KEY,
      fastmodel INTEGER NOT NULL DEFAULT 0,
      waitmsgs INTEGER NOT NULL DEFAULT 1
    )
  `);
}

export function status(type, message) {
  console.log(`[${String(type).toUpperCase()}] ${message}`);
}

export function ensureUserConf(storage, userId) {
  ensureSchema(storage);
  storage.sql.exec(
    `INSERT INTO userconf (user_id, fastmodel, waitmsgs)
     VALUES (?, ?, ?)
     ON CONFLICT(user_id) DO NOTHING`,
    userId,
    DEFAULT_USERCONF.fastmodel,
    DEFAULT_USERCONF.waitmsgs
  );
}

export function getUserConf(storage, userId) {
  ensureUserConf(storage, userId);
  const row = storage.sql
    .exec("SELECT fastmodel, waitmsgs FROM userconf WHERE user_id = ?", userId)
    .toArray()[0];

  return {
    fastmodel: Boolean(row?.fastmodel),
    waitmsgs: row ? Boolean(row.waitmsgs) : true
  };
}

export function userConf(storage, userId, option, value) {
  const allowed = new Set(["fastmodel", "waitmsgs"]);
  if (!allowed.has(option)) {
    throw new Error(`Unknown user config option: ${option}`);
  }

  ensureUserConf(storage, userId);
  storage.sql.exec(
    `UPDATE userconf SET ${option} = ? WHERE user_id = ?`,
    value ? 1 : 0,
    userId
  );
  status("filesystem", `Wrote ${option}=${Boolean(value)} to userconf for ${userId}.`);
}

export function clearMemory(storage, userId, persona) {
  ensureSchema(storage);
  storage.sql.exec("DELETE FROM memory WHERE user_id = ?", userId);
  storage.sql.exec(
    "INSERT INTO memory (user_id, role, content, created_at) VALUES (?, 'system', ?, ?)",
    userId,
    persona,
    Date.now()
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

export function readMemory(storage, userId, persona) {
  ensureSchema(storage);
  let rows = storage.sql
    .exec(
      "SELECT role, content FROM memory WHERE user_id = ? ORDER BY id ASC",
      userId
    )
    .toArray();

  if (rows.length === 0) {
    clearMemory(storage, userId, persona);
    rows = [{ role: "system", content: persona }];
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

async function requestCompletion({ config, env, model, messages, useFallback }) {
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
 */
export async function callAPI({ storage, userId, model, message, config, env }) {
  const persona = config.personas?.[config.defaultPersona] ?? "";
  const history = readMemory(storage, userId, persona);
  const messages = [...history, { role: "user", content: message }];

  status("ai", `Called AI as ${userId} using ${model}: ${message}`);

  let result;
  try {
    result = await requestCompletion({
      config,
      env,
      model,
      messages,
      useFallback: false
    });
  } catch (primaryError) {
    if (endpointUrl(config.endpointFallback)) {
      status("ai", "AI server failed to respond. Attempting fallback endpoint...");
      try {
        result = await requestCompletion({
          config,
          env,
          model,
          messages,
          useFallback: true
        });
      } catch (fallbackError) {
        status("ai", "Fallback AI server failed to respond. Attempting fast model...");
        try {
          result = await requestCompletion({
            config,
            env,
            model: config.fastModel || model,
            messages,
            useFallback: true
          });
        } catch (fastError) {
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

  addMemory(storage, userId, "user", message);
  addMemory(storage, userId, "assistant", answer);
  status("ai", `Successful response: ${answer}`);

  return answer;
}
