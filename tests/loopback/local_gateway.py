"""Isolated test gateway. Only the private stdin channel selects the daemon and task.

The synthetic provider is an in-process callable with no network listener. Its
SQLite transaction also enqueues the actual receipt before any settlement I/O.
"""

import hashlib
import json
import os
import sqlite3
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import httpx


def digest(verify):
    h = hashlib.sha256()
    for arg in ('custom', 'python -B -u -m lb_budget main', 'python -B -u -m lb_budget verify' if verify else ''):
        raw = arg.encode()
        h.update(len(raw).to_bytes(8, 'big') + raw)
    return h.hexdigest()


def provider(db, task, request, phase):
    # This fixture models a local authority issuing one durable bill per call.
    tokens, minor = {'main': (3, 2), 'verify': (4, 1)}[phase]
    with db:
        db.execute('INSERT INTO bills VALUES(?,?,?,?,?,0)', (task, request, phase, tokens, minor))
    print('forwarded', phase, request, 'tokens', tokens, 'USD minor', minor)


def deliver(db, client, task, copies):
    pending = db.execute('SELECT request,tokens,minor FROM bills WHERE task=? AND delivered=0', (task,)).fetchall()
    for request, tokens, minor in pending:
        payload = dict(event='settle', request_id=request, tokens=tokens, cost=dict(currency='USD', minor=minor))
        with ThreadPoolExecutor(max_workers=copies) as workers:
            replies = list(workers.map(lambda _: client.post('events', json=payload), range(copies)))
        print('settlement', request, [res.status_code for res in replies])
        if not all(res.status_code == 200 for res in replies):
            return False
        with db:
            db.execute('UPDATE bills SET delivered=1 WHERE task=? AND request=?', (task, request))
    return True


def serve(config, client, db):
    task, attempt = config['task'], config['attempt']
    db.execute('CREATE TABLE IF NOT EXISTS bills(task TEXT,request TEXT PRIMARY KEY,phase TEXT,'
               'tokens INTEGER,minor INTEGER,delivered INTEGER)')
    if not deliver(db, client, task, 4):
        raise RuntimeError('replay rejected')
    if config['replay_only']:
        return
    heartbeat = dict(event='heartbeat', tokens=True, currency='USD', attempt=attempt,
                     runner_sha256=digest(config['verify']))
    inbox = Path(task + '.request')
    deadline = renewal = 0
    while True:
        now = time.monotonic()
        if Path('disconnect').exists():
            deadline = renewal = 0
        elif now >= renewal:
            try:
                response = client.post('events', json=heartbeat)
                online = response.status_code == 200 and response.json()['online']
            except httpx.TransportError:
                online = False
            deadline = now + 5 if online else 0
            renewal = now + 1
            print('renewal', round(now, 3), online)
        if not inbox.exists():
            time.sleep(0.03)
            continue
        phase, request = inbox.read_text().split()
        inbox.unlink()
        status = 'offline'
        if phase in (['main', 'verify'] if config['verify'] else ['main']) and time.monotonic() < deadline:
            event = dict(event='begin', request_id=request, attempt=attempt)
            try:
                result = client.post('events', json=event)
            except httpx.TransportError:
                deadline = 0
            else:
                print('admission', request, result.status_code)
                status = 'denied'
                if result.status_code == 200 and result.json()['online'] and time.monotonic() < deadline:
                    provider(db, task, request, phase)
                    if request == config['interrupt']:
                        os._exit(73)  # durable provider result, no settlement sent yet
                    status = 'settled' if deliver(db, client, task, 1) else 'pending'
        Path(task + '.tmp').write_text(status)
        Path(task + '.tmp').replace(task + '.reply')


if __name__ == '__main__':
    cfg = json.load(sys.stdin)
    key = cfg.pop('key')
    headers = {'Authorization': 'Bearer ' + key, 'X-Lockbay-Client': 'usage-gateway'}
    base = f"http://127.0.0.1:{int(cfg['port'])}/api/workspaces/{cfg['workspace']}/tasks/{cfg['task']}/usage/"
    with httpx.Client(base_url=base, headers=headers, trust_env=False, timeout=12) as api:
        serve(cfg, api, sqlite3.connect('outbox.db'))
