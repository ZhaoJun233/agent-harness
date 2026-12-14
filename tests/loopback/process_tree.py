"""Observe real terminal descendants without signaling arbitrary PIDs."""

import os
import subprocess
import sys
import time
import unittest

import psutil

from local_daemon import daemon, process, until, workspace

TREE = '''
import os, subprocess, sys, time
from pathlib import Path
role = int(sys.argv[1]) if len(sys.argv) > 1 else 0
Path(f'{role}.pid').write_text(str(os.getpid()))
if role < 2:
    subprocess.Popen([sys.executable, __file__, str(role+1)], start_new_session=os.name != 'nt')
end = time.monotonic() + 40
while time.monotonic() < end and not Path('cleanup').exists():
    if not role and Path('finish').exists():
        break
    time.sleep(0.05)
'''


def observe(repo):
    paths = [repo / f'{index}.pid' for index in range(3)]
    until(lambda: all(path.exists() and path.stat().st_size for path in paths), 15)
    tree = [psutil.Process(int(path.read_text())) for path in paths]
    assert len({proc.pid for proc in tree}) == len(tree)
    assert all(proc.is_running() and proc.status() != psutil.STATUS_ZOMBIE for proc in tree)
    assert tree[2].ppid() == tree[1].pid and tree[1].ppid() == tree[0].pid
    return tree


def detach(api, tree):
    client = 'import sys,httpx; url=sys.stdin.readline().strip(); ' \
             'headers={"Authorization":sys.stdin.readline().strip(),"X-Lockbay-Client":"desktop-ui"}; ' \
             'httpx.get(url,headers=headers,trust_env=False).raise_for_status()'
    request = f"{api.base_url}/api/workspaces\n{api.headers['authorization']}\n"
    subprocess.run([sys.executable, '-c', client], input=request, text=True, check=True, timeout=8)
    time.sleep(1)
    assert all(proc.is_running() for proc in tree)
    assert api.get('/api/health').status_code == 200


def start_tree(repo, api, base):
    agent = base + '/agents/agent-1'
    body = {'preset_id': 'custom', 'custom_cmd': 'python -u tree.py', 'use_worktree': False}
    result = api.post(agent + '/start', json=body).raise_for_status().json()
    if result['status'] == 'WAITING_APPROVAL':
        path = base + '/approvals'
        pending = until(lambda: api.get(path).raise_for_status().json())
        assert len(pending) == 1 and pending[0]['command'] == body['custom_cmd']
        api.post(path + '/' + pending[0]['request_id'], json={'approved': True}).raise_for_status()
    return observe(repo)


def exercise(cause, owner, repo):
    parent = None if cause == 'detach' else owner.pid
    with daemon(repo, parent) as (server, api, base):
        agent = base + '/agents/agent-1'
        tree = start_tree(repo, api, base)
        if cause == 'detach':
            detach(api, tree)
        start = time.monotonic()
        if cause in ('kill', 'detach'):
            assert api.post(agent + '/kill').raise_for_status().json()['killed'] is True
        elif cause == 'leader':
            (repo / 'finish').touch()
        elif cause == 'parent':
            owner.stdin.close()
            assert owner.wait(timeout=5) == 0 and server.wait(timeout=8) == 0
        else:
            server.kill()
            assert server.wait(timeout=5) != 0
        until(lambda: not any(proc.is_running() for proc in tree), 6)
        if cause in ('kill', 'leader', 'detach'):
            def idle():
                slots = api.get(base + '/agents').raise_for_status().json()['agents']
                return any(slot['agent_id'] == 'agent-1' and slot['pid'] is None and
                           slot['status'] in ('IDLE', 'STOPPED') for slot in slots)
            until(idle)
        print(cause, [proc.pid for proc in tree], 'gone', round(time.monotonic() - start, 3), 's')


class TreeTest(unittest.TestCase):
    def test_terminal_lifecycle(self):
        wait = [sys.executable, '-c', 'import sys;sys.stdin.read(1)']
        with process(wait, stdin=subprocess.PIPE) as sentinel:
            for cause in ('kill', 'leader', 'parent', 'crash', 'detach'):
                with self.subTest(cause=cause), workspace() as repo, process(wait, stdin=subprocess.PIPE) as owner:
                    (repo / 'tree.py').write_text(TREE, encoding='ascii')
                    try:
                        exercise(cause, owner, repo)
                        self.assertIsNone(sentinel.poll())
                    finally:
                        (repo / 'cleanup').touch()


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('assertions required')
    unittest.main(verbosity=2)
