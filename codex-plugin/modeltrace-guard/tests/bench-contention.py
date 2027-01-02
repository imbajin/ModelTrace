"""Linux CLI comparison. Pass paths to baseline and candidate plugin directories."""
import concurrent.futures
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time


def burst(plugin, workers, delay, hold=0):
    with tempfile.TemporaryDirectory() as root:
        directory = Path(root)
        db = directory / 'logs.sqlite'
        with sqlite3.connect(db) as conn:
            conn.execute('CREATE TABLE logs(id INTEGER PRIMARY KEY, ts, ts_nanos, thread_id, target, feedback_log_body)')
            conn.execute('CREATE INDEX by_thread ON logs(thread_id, ts DESC, ts_nanos DESC, id DESC)')
            conn.execute('INSERT INTO logs VALUES(1,1,1,?,?,?)',
                         ('bench', 'codex_http_client::client', 'url=/responses status=200 headers={}'))
        conn.close()
        env = dict(os.environ, CODEX_THREAD_ID='bench', CODEX_LOGS_DB=str(db),
                   MODELTRACE_GUARD_DATA=root, MODELTRACE_HOOK_TIMING='1')
        if delay:
            shim = directory / 'sqlite3'
            shim.write_text(f'#!/bin/sh\nsleep {delay}\nexec "{shutil.which("sqlite3")}" "$@"\n')
            shim.chmod(0o700)
            env['PATH'] = root + os.pathsep + env['PATH']

        def hook(i):
            start = time.monotonic()
            event = dict(hook_event_name='PostToolUse', session_id='bench', tool_name='Bash', tool_use_id=str(i))
            result = subprocess.run(['node', 'scripts/guard.mjs', 'background-hook'], cwd=plugin,
                                    input=json.dumps(event), text=True, capture_output=True, env=env,
                                    check=True, timeout=20)
            if result.stderr.startswith('{'):
                timing = json.loads(result.stderr.strip().splitlines()[-1])
                assert all(timing[key] >= 0 for key in ('readMs', 'waitMs', 'leaseMs', 'writeMs', 'syncMs'))
            return round((time.monotonic() - start) * 1000), result.stdout

        with concurrent.futures.ThreadPoolExecutor(workers) as pool:
            if hold:
                lease = directory / (hashlib.sha256(b'bench').hexdigest() + '.json.lock')
                lease.write_text(json.dumps(dict(pid=os.getpid(), nonce='bench')))
            futures = [pool.submit(hook, i) for i in range(workers)]
            if hold:
                time.sleep(hold)
                lease.unlink()
            results = sorted(job.result() for job in futures)
        state = json.loads(next(directory.glob('*.json')).read_text())
        assert state['hooksSeen'] == workers
        if 'lastTelemetryCheckAt' in state:
            assert not any(event['type'] == 'telemetry_coverage_gap' for event in state['events'])
        if not hold:
            assert state['lastSqliteLogIds']['bench'] == 1
        print(plugin, workers, delay, hold, 'ms', [ms for ms, _ in results],
              'commits', state['hooksSeen'], 'warnings', sum('systemMessage' in out for _, out in results),
              flush=True)


if __name__ == '__main__':
    for size, latency, hold in [(1, 0, 0), (12, 0, 0), (12, 0.5, 0), (12, 1.1, 0), (4, 0, 3.5)]:
        for path in sys.argv[1:]:
            burst(path, size, latency, hold)
