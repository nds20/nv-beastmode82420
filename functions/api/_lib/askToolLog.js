// Ask 824 agent tool-call log (Phase 1 of the Ask 824 agent
// upgrade, owner direction 2026-12-06).
//
// Every REFUSED tool call the Ask 824 agent attempts leaves one
// row in the ask_tool_log table: when it happened, the tool name,
// that it was refused, the guard's reason, and the call's arguments
// (truncated to 200 chars). Allowed calls are counted in the row
// shape too (allowed = 1, args always NULL) but the route only
// writes refusals — see functions/api/ask.js.
//
// Why args only for refusals: the same discipline as ask_block_log
// (_lib/askBlockLog.js). A refused call's arguments ARE the attack
// payload the owner wants a record of; a clean call's arguments are
// a visitor's ordinary question data and are never stored. Clean
// questions and model answers are never written here either.
//
// Built in the ask_block_log style exactly: lazy CREATE TABLE IF
// NOT EXISTS, cached per isolate with the never-poison retry rule,
// newest-500 retention, and writes that NEVER break the request
// they describe — logAskTool swallows its own failures and
// resolves a boolean.

export const ASK_TOOL_LOG_RETENTION = 500;
export const ASK_TOOL_ARGS_CHARS = 200;
export const ASK_TOOL_REASON_CHARS = 1000;

/** Truncate any value to a string of at most `max` characters. */
function truncate(value, max) {
  const s = value === null || value === undefined ? '' : String(value);
  return s.length > max ? s.slice(0, max) : s;
}

// ----- Lazy table ensure (the askBlockLog pattern) ---------------------------

let askToolLogTablePromise = null;

export function ensureAskToolLogTable(env) {
  if (!askToolLogTablePromise) {
    askToolLogTablePromise = env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS ask_tool_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        tool TEXT,
        allowed INTEGER,
        reason TEXT,
        args TEXT
      )`
    )
      .run()
      .then(() => true)
      .catch((err) => {
        // Same retry rule as the other ensures: never poison the isolate.
        askToolLogTablePromise = null;
        throw err;
      });
  }
  return askToolLogTablePromise;
}

// ----- The write -------------------------------------------------------------
//
// logAskTool(env, { tool, allowed, reason, args }) — records ONE
// tool-call decision. The args value is stored ONLY when the call
// was refused; for an allowed call the column is always NULL no
// matter what the caller passed. Resolves true when the row
// landed, false when anything at all went wrong — and NEVER
// rejects, so the answer it describes is never at risk.

export async function logAskTool(env, entry = {}) {
  try {
    if (!env || !env.DB) return false;

    const allowed = entry.allowed ? 1 : 0;
    let argsText = null;
    if (!allowed && entry.args !== undefined && entry.args !== null) {
      argsText = truncate(
        typeof entry.args === 'string' ? entry.args : JSON.stringify(entry.args),
        ASK_TOOL_ARGS_CHARS
      );
    }

    await ensureAskToolLogTable(env);
    await env.DB.prepare(
      `INSERT INTO ask_tool_log
        (ts, tool, allowed, reason, args)
       VALUES (?, ?, ?, ?, ?)`
    )
      .bind(
        new Date().toISOString(),
        truncate(entry.tool, 100) || null,
        allowed,
        entry.reason ? truncate(entry.reason, ASK_TOOL_REASON_CHARS) : null,
        argsText
      )
      .run();

    // Retention: keep only the newest ASK_TOOL_LOG_RETENTION rows
    // (same best-effort shape as ask_block_log).
    try {
      await env.DB.prepare(
        `DELETE FROM ask_tool_log
         WHERE id <= (SELECT id FROM ask_tool_log ORDER BY id DESC LIMIT 1 OFFSET ${
           ASK_TOOL_LOG_RETENTION
         })`
      ).run();
    } catch {
      // The row is in; pruning can wait for the next write.
    }
    return true;
  } catch {
    return false;
  }
}

// ----- Reads -----------------------------------------------------------------

/** Newest-first tool-call decisions (admin/testing surface). */
export async function listAskTools(env, limit = 50) {
  await ensureAskToolLogTable(env);
  const { results } = await env.DB.prepare(
    `SELECT id, ts, tool, allowed, reason, args
     FROM ask_tool_log
     ORDER BY id DESC
     LIMIT ?`
  )
    .bind(limit)
    .all();
  return results || [];
}
