import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function getDefaultDbPath(env = process.env) {
  if (env.CODEX_LOGS_DB) return path.resolve(env.CODEX_LOGS_DB);
  return path.join(os.homedir(), '.codex', 'logs_2.sqlite');
}

export function extractHeadersJson(text) {
  if (typeof text !== 'string') return null;
  const match = text.match(/\bheaders\s*[:=]\s*\{/);
  if (!match) return null;
  const start = match.index + match[0].length - 1;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (escape) { escape = false; continue; }
    if (ch === '\\') { escape = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (!inString) {
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          const raw = text.slice(start, i + 1);
          try { return JSON.parse(raw); } catch { return null; }
        }
      }
    }
  }
  return null;
}

export function parseLogBody(body) {
  if (typeof body !== 'string') return {};
  const rawModel = body.match(/\bmodel=(?:"([^"]+)"|'([^']+)'|([^\s,}]+(?:\s+[^\s,}]+)*?))(?=\s+[^\s,}]+=|[,}]|$)/);
  const model = (rawModel?.[1] || rawModel?.[2] || rawModel?.[3] || '').replace(/^["']|["']$/g, '') || null;

  const rawTurnId = body.match(/\bturn(?:_|\.)id=(?:"([^"]+)"|'([^']+)'|([^\s,}]+))/);
  const turnId = (rawTurnId?.[1] || rawTurnId?.[2] || rawTurnId?.[3] || '').replace(/^["']|["']$/g, '') || null;

  const rawThreadId = body.match(/\bthread(?:_|\.)id=(?:"([^"]+)"|'([^']+)'|([^\s,}]+))/);
  const threadId = (rawThreadId?.[1] || rawThreadId?.[2] || rawThreadId?.[3] || '').replace(/^["']|["']$/g, '') || null;

  const status = body.match(/\bstatus=(\d+)/)?.[1] ? Number(body.match(/\bstatus=(\d+)/)[1]) : null;
  const method = body.match(/\bmethod=([A-Z]+)/)?.[1] || null;
  const rawHeaders = extractHeadersJson(body) || {};

  const headers = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    headers[key.toLowerCase()] = value;
  }

  // Fallback regex matching in case JSON was truncated or malformed
  const safetyBufferingEnabled = headers['x-codex-safety-buffering-enabled'] !== undefined
    ? (headers['x-codex-safety-buffering-enabled'] === 'true' || headers['x-codex-safety-buffering-enabled'] === true)
    : /"x-codex-safety-buffering-enabled":\s*(?:"true"|true)/i.test(body);

  const fasterModel = headers['x-codex-safety-buffering-faster-model']
    || body.match(/"x-codex-safety-buffering-faster-model":\s*"([^"]+)"/)?.[1]
    || null;

  const rawUsedPercent = headers['x-codex-primary-used-percent']
    || body.match(/"x-codex-primary-used-percent":\s*(?:"([^"]+)"|(\d+))/)?.[1]
    || body.match(/"x-codex-primary-used-percent":\s*(?:"([^"]+)"|(\d+))/)?.[2];
  const primaryUsedPercent = rawUsedPercent !== undefined && rawUsedPercent !== null && !isNaN(Number(rawUsedPercent))
    ? Number(rawUsedPercent)
    : null;

  const activeLimit = headers['x-codex-active-limit']
    || body.match(/"x-codex-active-limit":\s*"([^"]+)"/)?.[1]
    || null;

  const planType = headers['x-codex-plan-type']
    || body.match(/"x-codex-plan-type":\s*"([^"]+)"/)?.[1]
    || null;

  return {
    model,
    turnId,
    threadId,
    status,
    method,
    headers,
    safetyBufferingEnabled,
    fasterModel,
    primaryUsedPercent,
    activeLimit,
    planType,
  };
}

export function analyzeRecord(record, { expectedModel } = {}) {
  if (!record || typeof record.feedback_log_body !== 'string') return null;
  const parsed = parseLogBody(record.feedback_log_body);
  const requestedModel = parsed.model;
  const expected = expectedModel || requestedModel;
  const fasterModel = parsed.fasterModel;
  const safetyBufferingEnabled = parsed.safetyBufferingEnabled;
  const primaryUsedPercent = parsed.primaryUsedPercent;

  let degraded = false;
  let reason = null;

  if (safetyBufferingEnabled) {
    degraded = true;
    if (fasterModel && expected && fasterModel !== expected) {
      reason = `服务端启用 Safety Buffering 降级（实际模型: ${fasterModel}，低于预期: ${expected}）`;
    } else if (fasterModel) {
      reason = `服务端启用 Safety Buffering 降级（降级模型: ${fasterModel}）`;
    } else {
      reason = '服务端启用 Safety Buffering 降级通道';
    }
  } else if (fasterModel) {
    if (expected && fasterModel !== expected) {
      degraded = true;
      reason = `服务端返回备用模型（实际模型: ${fasterModel}，低于预期: ${expected}）`;
    } else if (!expected) {
      degraded = true;
      reason = `服务端返回备用模型（降级模型: ${fasterModel}）`;
    }
  } else if (expected && requestedModel && expected !== requestedModel) {
    degraded = true;
    reason = `请求模型 (${requestedModel}) 与预期模型 (${expected}) 不一致`;
  }

  return {
    logId: record.id,
    ts: record.ts,
    requestedModel,
    expectedModel: expected,
    fasterModel,
    safetyBufferingEnabled,
    primaryUsedPercent,
    activeLimit: parsed.activeLimit,
    planType: parsed.planType,
    turnId: parsed.turnId,
    threadId: parsed.threadId,
    status: parsed.status,
    degraded,
    reason,
    headers: parsed.headers,
  };
}

export async function runQueryWithCli(dbPath, sql, { timeout = 2000 } = {}) {
  const resolved = path.resolve(dbPath);
  const cliTimeout = Math.min(2000, Math.max(50, timeout));
  return new Promise((resolve, reject) => {
    execFile('sqlite3', ['-cmd', `.timeout ${cliTimeout}`, '-json', `file:${resolved}?mode=ro`, sql], { timeout: cliTimeout, encoding: 'utf8' }, (error, stdout) => {
      if (error) return reject(error);
      const trimmed = (stdout || '').trim();
      if (!trimmed) return resolve([]);
      try {
        resolve(JSON.parse(trimmed));
      } catch (err) {
        reject(err);
      }
    });
  });
}

export async function runQueryWithNodeSqlite(dbPath, sql, { timeout = 2000 } = {}) {
  const { DatabaseSync } = await import('node:sqlite');
  const resolved = path.resolve(dbPath);
  const db = new DatabaseSync(resolved, { readOnly: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${Math.min(2000, Math.max(50, timeout))};`);
    const rows = db.prepare(sql).all();
    return rows || [];
  } finally {
    db.close();
  }
}

export async function runQuery(dbPath, sql, options = {}) {
  if (typeof options.execFn === 'function') return options.execFn(dbPath, sql, options);
  const now = Date.now();
  const deadline = options.deadline ?? (options.timeout !== undefined ? now + options.timeout : now + 2000);
  const remainingTotal = deadline - now;
  if (remainingTotal <= 10) {
    throw new Error('SQLite query timed out (budget exhausted)');
  }
  const cliTimeout = Math.min(options.timeout ?? 2000, Math.max(10, remainingTotal));
  try {
    return await runQueryWithCli(dbPath, sql, { ...options, timeout: cliTimeout });
  } catch (cliErr) {
    const remFallback = deadline - Date.now();
    if (remFallback <= 10) {
      throw cliErr;
    }
    try {
      const fallbackTimeout = Math.min(options.timeout ?? 2000, remFallback);
      return await runQueryWithNodeSqlite(dbPath, sql, { ...options, timeout: fallbackTimeout });
    } catch (nodeErr) {
      throw nodeErr || cliErr;
    }
  }
}

export async function queryLatestRecord({ dbPath, sessionId, limit = 500, env = process.env, execFn, allowGlobalFallback = false, timeout, deadline } = {}) {
  const targetDb = path.resolve(dbPath || getDefaultDbPath(env));
  if (!existsSync(targetDb)) return null;

  const resolvedDeadline = deadline ?? (timeout !== undefined ? Date.now() + timeout : undefined);

  const sessionIds = Array.from(new Set((Array.isArray(sessionId) ? sessionId : [sessionId]).filter((id) => typeof id === 'string' && id.trim().length > 0)));
  if (sessionIds.length > 0) {
    const list = sessionIds.map((id) => `'${String(id).replace(/'/g, "''")}'`).join(', ');
    const clause = sessionIds.length === 1 ? `thread_id = ${list}` : `thread_id IN (${list})`;
    const sql = `SELECT id, ts, feedback_log_body FROM logs WHERE ${clause} AND target = 'codex_http_client::client' AND feedback_log_body LIKE '%/responses%' ORDER BY ts DESC, ts_nanos DESC, id DESC LIMIT 1;`;
    const rows = await runQuery(targetDb, sql, { execFn, timeout, deadline: resolvedDeadline });
    if (Array.isArray(rows) && rows.length > 0) return rows[0];
    if (!allowGlobalFallback) return null;
  }

  if (!allowGlobalFallback) return null;

  const sql = `SELECT id, ts, feedback_log_body FROM logs WHERE target = 'codex_http_client::client' AND feedback_log_body LIKE '%/responses%' ORDER BY id DESC LIMIT 1;`;
  const rows = await runQuery(targetDb, sql, { execFn, timeout, deadline: resolvedDeadline });
  if (Array.isArray(rows) && rows.length > 0) return rows[0];
  return null;
}

export async function queryLatestRecordsPerSession({ dbPath, sessionIds = [], cursors, lookback = false, env = process.env, execFn, timeout, deadline } = {}) {
  const targetDb = path.resolve(dbPath || getDefaultDbPath(env));
  if (!existsSync(targetDb)) return [];

  const uniqueIds = Array.from(new Set(sessionIds.filter((id) => typeof id === 'string' && id.trim().length > 0)));
  if (!uniqueIds.length) return [];

  const resolvedDeadline = deadline ?? (timeout !== undefined ? Date.now() + timeout : undefined);

  const subqueries = uniqueIds.map((id) => {
    const escaped = `'${String(id).replace(/'/g, "''")}'`;
    const cursor = cursors?.[id];
    // Only the hook asks for context. A newly tracked session must never
    // replay its history. Bound both the lookup and the returned log bodies.
    const limit = lookback && Number.isSafeInteger(cursor) ? 8 : 1;
    const latest = `SELECT id, ts, ts_nanos, feedback_log_body, thread_id FROM logs WHERE thread_id = ${escaped} AND target = 'codex_http_client::client' AND feedback_log_body LIKE '%/responses%' ORDER BY ts DESC, ts_nanos DESC, id DESC LIMIT ${limit}`;
    // Keep the newest timestamp as a sentinel even when its payload has
    // been seen. A later insert with an older timestamp must not replace it.
    if (limit > 1) {
      return `SELECT id, ts, ts_nanos, CASE WHEN id > ${cursor} THEN feedback_log_body END AS feedback_log_body, thread_id FROM (${latest})`;
    }
    // Filter *after* LIMIT to preserve timestamp ordering even for late inserts.
    // Never serialize an already committed payload across the CLI boundary.
    return `SELECT * FROM (${latest})` + (Number.isSafeInteger(cursor) ? ` WHERE id > ${cursor}` : '');
  });
  const sql = subqueries.join(' UNION ALL ') + ';';
  const rows = await runQuery(targetDb, sql, { execFn, timeout, deadline: resolvedDeadline });
  return Array.isArray(rows) ? rows : [];
}

export async function readSqliteBatch({ dbPath, sessionIds = [], cursors, lookback = false, env = process.env, execFn, timeout, deadline } = {}) {
  try {
    const targetDb = path.resolve(dbPath || getDefaultDbPath(env));
    if (!existsSync(targetDb)) return { checked: false, reason: 'database_not_found', rows: [] };
    if (!sessionIds.length) return { checked: true, rows: [] };
    const resolvedDeadline = deadline ?? (timeout !== undefined ? Date.now() + timeout : undefined);
    if (resolvedDeadline && Date.now() >= resolvedDeadline) {
      return { checked: false, error: 'SQLite query deadline exceeded (budget exhausted)', rows: [] };
    }
    const rows = await queryLatestRecordsPerSession({ dbPath: targetDb, sessionIds, cursors, lookback, env, execFn, timeout, deadline: resolvedDeadline });
    return { checked: true, rows };
  } catch (error) {
    return { checked: false, error: error.message, rows: [] };
  }
}

// Resolve cursors and model expectations only against the committed state.
export function analyzeSqliteBatch(rows, sessions) {
  const results = [];
  for (const sessConfig of sessions) {
    const matches = rows.filter((r) => {
      const tid = (r.thread_id || parseLogBody(r.feedback_log_body).threadId || '').trim();
      return tid === sessConfig.sessionId || tid.toLowerCase() === sessConfig.sessionId.toLowerCase();
    });
    const [row, ...prior] = matches.sort((a, b) => b.ts - a.ts || b.ts_nanos - a.ts_nanos || b.id - a.id);
    if (!row) {
      results.push({ sessionId: sessConfig.sessionId, checked: true, record: null, degraded: false });
      continue;
    }
    if (sessConfig.lastLogId !== null && sessConfig.lastLogId !== undefined && row.id <= sessConfig.lastLogId) {
      results.push({ sessionId: sessConfig.sessionId, checked: true, record: null, alreadySeen: true, degraded: false });
      continue;
    }
    const expected = { expectedModel: sessConfig.expectedModel };
    const analysis = analyzeRecord(row, expected);
    // A healthy response between two degradations breaks the streak even
    // when its hook loses the commit race. It cannot confirm a canary.
    const afterResetIds = [];
    let reset;
    if (analysis?.degraded) {
      for (const earlier of prior) {
        if (earlier.id <= (sessConfig.committedId || 0) || earlier.id >= row.id) continue;
        const previous = analyzeRecord(earlier, expected);
        if (!previous) continue;
        if (!previous.degraded) { reset = earlier; break; }
        afterResetIds.push(earlier.id);
      }
    }
    results.push({
      sessionId: sessConfig.sessionId,
      checked: true,
      degraded: Boolean(analysis?.degraded),
      reason: analysis?.reason || null,
      record: analysis,
      ...(reset ? { resetId: reset.id, afterResetIds } : {}),
    });
  }
  return { checked: true, results };
}

export async function checkSqliteSessions({ sessions = [], ...options } = {}) {
  const batch = await readSqliteBatch({ ...options, sessionIds: sessions.map(s => s.sessionId).filter(Boolean) });
  if (batch.checked) return analyzeSqliteBatch(batch.rows, sessions);
  const { rows, ...failure } = batch;
  return { ...failure, results: [] };
}

export async function checkSqliteLatest({ dbPath, sessionId, expectedModel, lastLogId = null, env = process.env, execFn, allowGlobalFallback = false, timeout, deadline } = {}) {
  try {
    const targetDb = path.resolve(dbPath || getDefaultDbPath(env));
    if (!existsSync(targetDb)) return { checked: false, reason: 'database_not_found', degraded: false };
    const resolvedDeadline = deadline ?? (timeout !== undefined ? Date.now() + timeout : undefined);
    if (resolvedDeadline && Date.now() >= resolvedDeadline) {
      return { checked: false, error: 'SQLite query deadline exceeded (budget exhausted)', degraded: false };
    }
    const row = await queryLatestRecord({ dbPath: targetDb, sessionId, env, execFn, allowGlobalFallback, timeout, deadline: resolvedDeadline });
    if (!row) return { checked: true, record: null, degraded: false };
    if (lastLogId !== null && lastLogId !== undefined && row.id <= lastLogId) {
      return { checked: true, record: null, alreadySeen: true, degraded: false };
    }
    const analysis = analyzeRecord(row, { expectedModel });
    return {
      checked: true,
      degraded: Boolean(analysis?.degraded),
      reason: analysis?.reason || null,
      record: analysis,
    };
  } catch (error) {
    return { checked: false, error: error.message, degraded: false };
  }
}

const isDirectCall = (entryUrl) => {
  if (!process.argv[1]) return false;
  const target = fileURLToPath(entryUrl);
  if (path.resolve(process.argv[1]) === target) return true;
  try { return existsSync(process.argv[1]) && realpathSync(process.argv[1]) === target; } catch { return false; }
};

if (isDirectCall(import.meta.url)) {
  const args = process.argv.slice(2);
  const options = {};
  for (let i = 0; i < args.length; i += 2) {
    const k = args[i].replace(/^--/, '');
    options[k] = args[i + 1];
  }
  const result = await checkSqliteLatest({
    dbPath: options.db,
    sessionId: options.session,
    expectedModel: options.expected,
    allowGlobalFallback: !options.session,
  });
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}
