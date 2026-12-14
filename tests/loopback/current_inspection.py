"""Delay exactly one Git root resolution or metadata inspection in a disposable clone."""

import os
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

from websockets.sync.client import connect

from current_budget import pool, row
from current_budget_restart import workspace
from current_manual_git import SHIM, environment
from current_metering import Gateway, instance, task
from current_snapshot import install_delay, probe
from local_daemon import ORIGIN, until


def exercise(repo, extra, op):
    # rev-parse never reads the index. Invoke a real clean filter just before forwarding it.
    check = 'args.last().is_some_and(|v| v=="' + ('--git-common-dir' if op == 'resolve' else '--show-toplevel') + '")'
    shim = SHIM.replace('args.windows(2).any(|w| w[0]=="worktree" && w[1]=="remove")',
                        'std::path::Path::new(".git/info/attributes").exists() && ' + check)
    with patch.dict(os.environ, environment(repo.parent, op, shim)), instance(repo) as (ctx, headers):
        home, api, base = ctx
        peer = home / 'peer'
        peer.mkdir()
        other = api.post('/api/workspaces', json={'repo_root': str(peer)}).raise_for_status().json()
        other_base = '/api/workspaces/' + other['active_workspace_id']
        original = api.post(base + '/focus').raise_for_status().json()
        caller, billing = [Gateway(ctx, headers, task(ctx, tokens=100)) for _ in range(2)]
        with pool(ctx, seconds=90, count=2), ThreadPoolExecutor(max_workers=2) as workers:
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
                root = repo if op == 'health' else extra
                install_delay(root, root)
                caller.ready()
                billing.ready()
                billing.send('begin', attempt=1, request_id='in-flight')
                if op == 'health':
                    action = workers.submit(api.get, '/api/health', timeout=40)
                else:
                    action = workers.submit(api.post, '/api/workspaces', json={'repo_root': str(root)}, timeout=40)
                marker = root.parent / 'entered'
                until(lambda: marker.exists() and marker.stat().st_size or action.done(), 25)
                assert not action.done(), action.result().text
                if op == 'health':
                    focus = workers.submit(api.post, other_base + '/focus', timeout=40)
                result = probe(ctx, None, caller, billing, float(marker.read_text()), stream,
                               inspection=(root.parent, other_base, action))
                if op == 'health':
                    assert focus.result().raise_for_status().elapsed.total_seconds() < 5
                    assert result['active_workspace_id'] == other['active_workspace_id']
                    assert result['active_workspace']['repo_root'] == str(peer)
                else:
                    assert result['revision'] == original['revision'] + 1
                    opened, = [w for w in result['workspaces'] if w['workspace_id'] == result['active_workspace_id']]
                    assert opened['repo_root'] == str(root) and opened['head_commit']
                print(op, 'consistent publication', action.result().elapsed.total_seconds())


class Inspection(unittest.TestCase):
    def test_inspection(self):
        for op in ('health', 'resolve', 'inspect'):
            print('OPERATION', op)
            with self.subTest(op=op), workspace() as extra, workspace() as repo:
                exercise(repo, extra, op)


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('assertions required')
    unittest.main(verbosity=2)
