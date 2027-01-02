// Non-telemetry suites expect a successful empty read, even when a hook
// supplies its own env without CODEX_LOGS_DB. Never query the developer's DB.
import { after } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const home = await mkdtemp(path.join(tmpdir(), 'guard-test-home-'));
const dbPath = path.join(home, '.codex', 'logs_2.sqlite');
const saved = new Map(['HOME', 'USERPROFILE', 'CODEX_LOGS_DB'].map(key => [key, process.env[key]]));
after(async () => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(home, { recursive: true, force: true, maxRetries: 5 });
});
await mkdir(path.dirname(dbPath));
const schema = 'CREATE TABLE logs(id INTEGER PRIMARY KEY, ts, ts_nanos, thread_id, target, feedback_log_body)';
const sqlite = process.getBuiltinModule?.('node:sqlite');
if (sqlite) {
  const db = new sqlite.DatabaseSync(dbPath);
  try { db.exec(schema); } finally { db.close(); }
} else {
  execFileSync('sqlite3', [dbPath, schema]);
}
process.env.HOME = process.env.USERPROFILE = home;
delete process.env.CODEX_LOGS_DB;
