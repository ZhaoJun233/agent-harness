"""Probe a real merge and git worktree remove in disposable file-only clones."""

import json
import os
import shutil
import subprocess
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from websockets.sync.client import connect

from current_budget import pool, row, terminal
from current_budget_restart import workspace
from current_metering import Gateway, instance, runner, task
from current_snapshot import install_delay, probe
from current_transport import channel
from local_daemon import ORIGIN, daemon, until

# A forced removal does not inspect working files. Run the same clean filter
# once at that precise Git invocation, then forward the original arguments.
SHIM = '''
use std::{env,process::{exit,Command}};
fn main() {
    let git = r#"REAL_GIT_PATH"#;
    let args: Vec<_> = env::args_os().skip(1).collect();
    if args.windows(2).any(|w| w[0]=="worktree" && w[1]=="remove") {
        assert!(Command::new(git).args(["hash-object","--path=README.md","README.md"])
            .output().unwrap().status.success());
    }
    exit(Command::new(git).args(args).status().unwrap().code().unwrap_or(1));
}
'''


def environment(home, op, shim=SHIM):
    if op == 'merge':
        return {}
    src = home / 'delay.rs'
    src.write_text(shim.replace('REAL_GIT_PATH', shutil.which('git')), encoding='utf-8')
    subprocess.run(['rustc', src, '-o', home / ('git.exe' if os.name == 'nt' else 'git')], check=True)
    return dict(PATH=str(home) + os.pathsep + os.environ['PATH'])


def exercise(ctx, headers, repo, op):
    home, api, base = ctx
    peer = home / 'peer'
    peer.mkdir()
    other = api.post('/api/workspaces', json={'repo_root': str(peer)}).raise_for_status().json()
    other_base = '/api/workspaces/' + other['active_workspace_id']
    assert other_base != base
    key = task(ctx, 'approval')
    with pool(ctx, seconds=60):
        until(lambda: (home / (key + '.calls')).exists(), 30)
        api.post(base + '/agents/agent-1/kill').raise_for_status()
        initial = terminal(ctx, key)
        assert initial['status'] == 'FAILED'
    path = Path(initial['worktree_path'])
    caller, billing = [Gateway(ctx, headers, task(ctx, tokens=100)) for _ in range(2)]
    with pool(ctx, seconds=90, count=2), ThreadPoolExecutor(max_workers=1) as workers:
        for gate in (caller, billing):
            until(lambda: row(ctx, gate.key)['worktree_path'], 40)
        for gate in (caller, billing):
            gate.ready()
            gate.tree()
        agent = row(ctx, caller.key)['assigned_agent_id']
        ticket = api.post('/api/auth/ws-ticket').raise_for_status().json()['ticket']
        url = f"ws://127.0.0.1:{api.base_url.port}/ws/terminal/{base.split('/')[-1]}/{agent}"
        with connect(url + '?ticket=' + ticket, origin=ORIGIN, proxy=None) as stream:
            stream.recv(timeout=4)
            install_delay(repo, repo)
            caller.ready()
            billing.ready()
            billing.send('begin', attempt=1, request_id='in-flight')
            route = base + ('/tasks/' if op in ('retry', 'delete') else '/worktrees/') + key
            started = time.monotonic()
            if op in ('merge', 'retry'):
                action = workers.submit(api.post, route + '/' + op, timeout=45, json={})
            else:
                action = workers.submit(api.delete, route, timeout=45)
            marker = home / 'entered'
            # Git may spend more than one lease preparing the worktree before
            # the filter starts. Keep both gateways live until probe takes over.
            renew_at = started + 1

            def entered():
                nonlocal renew_at
                if action.done() or (marker.exists() and marker.stat().st_size):
                    return True
                if time.monotonic() >= renew_at:
                    for gate in (caller, billing):
                        before = time.monotonic()
                        reply = gate.send('heartbeat', attempt=1, tokens=True, currency='USD', runner_sha256=runner())
                        elapsed = time.monotonic() - before
                        print(f'pre-filter +{before-started:.3f} heartbeat {elapsed:.4f}s online={reply["online"]}')
                        assert elapsed < 5 and reply['online']
                    renew_at = time.monotonic() + 1
                return False

            until(entered, 30)
            if action.done():
                raise AssertionError(action.result().text)
            start = float(marker.read_text())
            print(f'{op} filter entered after {start-started:.4f}s')
            done = probe(ctx, key, caller, billing, start, stream,
                         manual=(initial, other_base, action))
        rows = {r['task_id']: r for r in api.get(base + '/tasks').raise_for_status().json()}
        assert path.exists() == (op == 'merge')
        if op == 'merge':
            assert not done['merged'] and rows[key] == initial
        elif op == 'retry':
            assert rows[key] == done and done['status'] == 'PENDING' and not done['worktree_id']
        elif op == 'delete':
            assert done['deleted'] and key not in rows
        else:
            assert done['removed'] and rows[key]['status'] == 'FAILED' and not rows[key]['worktree_id']
        print(op, 'consistent publication, elapsed', action.result().elapsed.total_seconds())


class ManualContention(unittest.TestCase):
    def test_partial_removal_unbinds_only_after_directory_is_gone(self):
        with workspace() as repo, daemon(repo) as (_, api, base), channel(api) as events:
            def slot():
                rows = api.get(base + '/agents').raise_for_status().json()['agents']
                return next(row for row in rows if row['agent_id'] == 'agent-1')

            route = base + '/worktrees/agent-1'
            req = dict(preset_id='custom', custom_cmd='git --version', use_worktree=True)
            api.post(base + '/agents/agent-1/start', json=req).raise_for_status()
            until(lambda: slot()['status'] == 'IDLE', 25)
            before = slot()
            assert before['worktree_id'] == 'agent-1'
            tree = Path(before['worktree_path'])
            subprocess.run(['git', 'worktree', 'lock', tree], cwd=repo, check=True)
            try:
                assert api.delete(route).status_code == 409
                assert tree.is_dir() and slot() == before
            finally:
                subprocess.run(['git', 'worktree', 'unlock', tree], cwd=repo, check=True)

            # Block just the branch release in this disposable clone.
            lock = repo / '.git/refs/heads/lockbay/agent-1.lock'
            lock.touch(exist_ok=False)
            try:
                assert api.delete(route, timeout=25).status_code == 409
                assert not tree.exists()
                after = dict(before, worktree_id=None, worktree_path=None)
                assert slot() == after
                seen = []
                while not seen or seen[-1] != after:
                    event = json.loads(events.recv(timeout=5))
                    if event['type'] == 'agent_status':
                        seen.append(event['payload'])
                assert seen[-2] == before
            finally:
                lock.unlink()
            assert api.delete(route).raise_for_status().json()['removed']
            assert slot() == after and not (repo / '.lockbay/env-links/agent-1.json').exists()

    def test_operations(self):
        for op in ('merge', 'retry', 'delete', 'remove'):
            print('OPERATION', op)
            with self.subTest(op=op), workspace() as repo, patch.dict(os.environ, environment(repo.parent, op)):
                with instance(repo) as (ctx, headers):
                    exercise(ctx, headers, repo, op)


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('assertions required')
    unittest.main(verbosity=2)
