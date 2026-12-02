// Ask 824 blocked-prompt log (owner + Claude direction, 2026-12-02:
// "log blocked prompts — a real record of attacks caught").
//
// Every question 824 Shield's AI input guard blocks at POST /api/ask
// leaves one row in the ask_block_log table: when it happened, the
// guard's score, the reasons that fired, and the question itself
// (truncated to 200 chars). Blocked attempts ONLY — clean questions
// and model answers are never written here.
//
// Why a dedicated table instead of the error_logs airlock
// (_lib/errorLog.js)? That table's discipline is test-asserted:
// a row carries NO request body, ever. A blocked prompt IS request
// body — it is the attack payload the owner asked to keep — so it
// gets its own table, built in the airlock's exact style: lazy
// CREATE TABLE IF NOT EXISTS (the donations/offers pattern), cached
// per isolate with the same never-poison retry rule, newest-500
// retention, and writes that NEVER break the request they describe:
// logAskBlock swallows its own failures and resolves a boolean.

export const ASK_BLOCK_LOG_RETENTION = 500;
export const ASK_BLOCK_QUESTION_CHARS = 200;
export const ASK_BLOCK_REASONS_CHARS = 1000;

/** Truncate any value to a string of at most `max` characters. */
function truncate(value, max) {
  const s = value === null || value === undefined ? '' : String(value);
  return s.length > max ? s.slice(0, max) : s;
}

// ----- Lazy table ensure (the errorLog/donations pattern) -------------------

let askBlockLogTablePromise = null;

export function ensureAskBlockLogTable(env) {
  if (!askBlockLogTablePromise) {
    askBlockLogTablePromise = env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS ask_block_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        score INTEGER,
        reasons TEXT,
        question TEXT
      )`
    )
      .run()
      .then(() => true)
      .catch((err) => {
        // Same retry rule as the other ensures: never poison the isolate.
        askBlockLogTablePromise = null;
        throw err;
      });
  }
  return askBlockLogTablePromise;
}

// ----- The write -------------------------------------------------------------
//
// logAskBlock(env, { score, reasons, question }) — records ONE blocked
// attempt. Resolves true when the row landed, false when anything at
// all went wrong — and NEVER rejects, so the 403 it describes is
// never at risk.

export async function logAskBlock(env, entry = {}) {
  try {
    if (!env || !env.DB) return false;

    const reasonsText = Array.isArray(entry.reasons)
      ? JSON.stringify(entry.reasons)
      : String(entry.reasons ?? '');

    await ensureAskBlockLogTable(env);
    await env.DB.prepare(
      `INSERT INTO ask_block_log
        (ts, score, reasons, question)
       VALUES (?, ?, ?, ?)`
    )
      .bind(
        new Date().toISOString(),
        Number.isFinite(Number(entry.score)) ? Math.floor(Number(entry.score)) : null,
        reasonsText ? truncate(reasonsText, ASK_BLOCK_REASONS_CHARS) : null,
        truncate(entry.question, ASK_BLOCK_QUESTION_CHARS)
      )
      .run();

    // Retention: keep only the newest ASK_BLOCK_LOG_RETENTION rows
    // (same best-effort shape as the error_logs airlock).
    try {
      await env.DB.prepare(
        `DELETE FROM ask_block_log
         WHERE id <= (SELECT id FROM ask_block_log ORDER BY id DESC LIMIT 1 OFFSET ${
           ASK_BLOCK_LOG_RETENTION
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

/** Newest-first blocked attempts (admin/testing surface). */
export async function listAskBlocks(env, limit = 50) {
  await ensureAskBlockLogTable(env);
  const { results } = await env.DB.prepare(
    `SELECT id, ts, score, reasons, question
     FROM ask_block_log
     ORDER BY id DESC
     LIMIT ?`
  )
    .bind(limit)
    .all();
  return results || [];
}
