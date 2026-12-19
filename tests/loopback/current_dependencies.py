"""Exercise the current scheduler using two existing Git trees in a private file-only clone."""

import hashlib
import json
import os
import subprocess
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

import psutil

from current_transport import channel
from local_daemon import ROOT, daemon, until


TIP = '0e4a14964bd666c77154ac6ff75ef8c4a01cab7c'
BASE = '44a442417be05f421fec1c07670b6f642bfc1a02'
MARKER = 'crates/lockbay-runtime/src/personal/mod.rs'
MODULE = '''
import hashlib, json, os, subprocess, sys, time
from pathlib import Path
home = Path(__file__).parent
name = Path(os.environ['LOCKBAY_PROMPT_FILE']).read_text(encoding='utf-8').strip()
stage = name + '-' + sys.argv[1]
assert Path.cwd().resolve().is_relative_to(home.resolve() / 'sample-repo')
def git(*args):
    return subprocess.check_output(['git', *args], timeout=12).decode().strip()
initial = git('rev-parse', 'HEAD')
if stage == 'advance-run':
    git('switch', '--quiet', '--detach', 'TIP_SHA')
marker = Path('MARKER_PATH')
result = dict(task=os.environ['LOCKBAY_TASK_ID'], agent=os.environ['LOCKBAY_AGENT_ID'],
              pid=os.getpid(), parent=os.getppid(), initial=initial, cwd=str(Path.cwd()),
              tree=git('rev-parse', 'HEAD^{tree}'), head=git('rev-parse', 'HEAD'),
              digest=hashlib.sha256(marker.read_bytes()).hexdigest() if marker.exists() else None)
git('diff', '--exit-code', 'HEAD', '--')
temp = home / (stage + '.tmp')
temp.write_text(json.dumps(result))
temp.rename(home / stage)
for tick in range(1200):
    if (home / (stage + '.go')).exists(): break
    time.sleep(0.05)
else: raise TimeoutError(stage)
print('OK-' + stage)
'''.replace('TIP_SHA', TIP).replace('MARKER_PATH', MARKER)


def git(repo, *args):
    return subprocess.check_output(['git', *args], cwd=repo, timeout=30).decode().strip()


@contextmanager
def sample():
    with tempfile.TemporaryDirectory(prefix='lb-deps-') as temp:
        home = Path(temp).resolve()
        repo = home / 'sample-repo'
        with patch.dict(os.environ, GIT_ALLOW_PROTOCOL='file', PYTHONPATH=temp):
            git(home, 'clone', '--quiet', '--depth=2', '--no-tags', ROOT.as_uri(), str(repo))
            assert git(repo, 'rev-parse', 'HEAD', 'HEAD^').splitlines() == [TIP, BASE]
            hooks = home / 'hooks'
            hooks.mkdir()
            guard = hooks / 'pre-commit'
            guard.write_bytes(b'#!/bin/sh\nexit 1\n')
            guard.chmod(0o700)
            git(repo, 'config', '--local', 'core.hooksPath', hooks.as_posix())
            yield repo
            assert set(git(repo, 'rev-list', '--all').splitlines()) == {BASE, TIP}


def tasks(api, base):
    result = {row['title']: row for row in api.get(base + '/tasks').raise_for_status().json()}
    for name, row in result.items():
        assert row['status'] not in ('FAILED', 'WAITING_APPROVAL'), (name, row['summary_result'])
    return result


def slots(api, base):
    rows = api.get(base + '/agents').raise_for_status().json()['agents']
    return {row['agent_id']: row for row in rows}


def observe(context, name, phase):
    repo, api, base, expected, observed = context
    stage = name + '-' + phase
    marker = repo.parent / stage
    state = 'RUNNING' if phase == 'run' else 'VERIFYING'

    def ready():
        table = tasks(api, base)
        if not marker.exists():
            return None
        record = json.loads(marker.read_text())
        assert record['task'] == table[name]['task_id'] and table[name]['status'] == state
        slot = slots(api, base)[record['agent']]
        assert slot['current_task_id'] == slot['worktree_id'] == record['task']
        assert slot['status'] == state and Path(slot['worktree_path']).samefile(record['cwd'])
        assert Path(record['cwd']).samefile(table[name]['worktree_path'])
        proc = psutil.Process(record['pid'])
        assert slot['pid'] in [proc.pid, proc.ppid()] and psutil.pid_exists(slot['pid'])
        if phase == 'run':
            assert slot['pid'] == proc.pid
        assert record['initial'] == (BASE if phase == 'run' and name != 'child' else expected[name][0])
        assert (record['head'], record['tree'], record['digest']) == expected[name]
        print(stage, record['agent'], 'slot pid', slot['pid'], 'python pid', proc.pid,
              'initial', record['initial'], 'final/tree/marker.sha256', *expected[name])
        observed[stage] = slot
        return psutil.Process(slot['pid'])

    return until(ready, 45)


def release(repo, stage, process):
    (repo.parent / (stage + '.go')).touch()
    until(lambda: not process.is_running(), 12)


def trace(stream, ids, observed):
    states = {name: [] for name in ids}
    agents = {name: [] for name in ids}
    labels = {value: key for key, value in ids.items()}
    idle = set()
    for index in range(1, 80):
        event = json.loads(stream.recv(timeout=8))
        row = event['payload']
        if event['type'] == 'task_updated':
            name = labels[row['task_id']]
            states[name].append((index, row['status']))
            print(index, name, row['status'])
        elif event['type'] == 'agent_status':
            name = labels.get(row['current_task_id'])
            print(index, name, row['agent_id'], row['status'], row['pid'])
            if name:
                agents[name].append((row['status'], row['pid']))
            elif row['status'] == 'IDLE':
                assert row['pid'] is None
                for key in ids:
                    if states[key] and states[key][-1][1] == 'COMPLETED' and row['agent_id'] == observed[key+'-run']['agent_id']:
                        idle.add(key)
                if 'child' in idle:
                    break
    assert idle == set(ids)
    for name, series in states.items():
        assert [status for _, status in series] == ['PENDING', 'RUNNING', 'VERIFYING', 'COMPLETED']
        main = observed[name+'-run']['pid']
        verify = observed[name+'-verify']['pid']
        assert main != verify
        lane = agents[name]
        assert lane[0] == ('RUNNING', None) and lane[1] == ('RUNNING', main)
        print(name, 'old run PID in VERIFYING event', ('VERIFYING', main) in lane)
        assert lane[2:] == [('RUNNING', None), ('VERIFYING', None),
                            ('VERIFYING', verify), ('VERIFYING', None)], lane
    assert states['stable'][-1][0] < states['advance'][-1][0] < states['child'][1][0]


def monitor_exit(context, proc):
    repo, api, base, _, observed = context
    key = observed['child-verify']['agent_id']
    (repo.parent / 'child-verify.go').touch()
    samples = []
    stale = []
    start = time.monotonic()
    while time.monotonic() - start < 25:
        alive = proc.is_running()
        sent = time.monotonic()
        row = slots(api, base)[key]
        if not alive and row['pid'] == proc.pid:
            stale.append((sent, time.monotonic()))
        stamp = round((time.monotonic() - start) * 1000, 1)
        sample = alive, row['status'], row['pid']
        if not samples or samples[-1][1] != sample:
            samples.append((stamp, sample))
        if row['status'] == 'IDLE':
            break
        time.sleep(0.015)
    print('ms after verifier release, alive before REST, state, pid', samples)
    if stale:
        print('REST samples with exited verifier PID', len(stale), 'minimum separation ms',
              round(max(0, stale[-1][0] - stale[0][1]) * 1000, 1))
    assert samples[-1][1][1:] == ('IDLE', None) and not proc.is_running()
    assert (False, 'VERIFYING', None) in [row for _, row in samples], samples
    assert not stale or stale[-1][0] - stale[0][1] < 0.1, stale


def sequence(context, ids, stream):
    repo, api, base, expected, observed = context
    first = observe(context, 'stable', 'run')
    second = observe(context, 'advance', 'run')
    assert observed['stable-run']['agent_id'] != observed['advance-run']['agent_id']
    release(repo, 'stable-run', first)
    release(repo, 'stable-verify', observe(context, 'stable', 'verify'))
    until(lambda: tasks(api, base)['stable']['status'] == 'COMPLETED', 25)
    time.sleep(0.8)
    assert tasks(api, base)['child']['attempt_count'] == 0
    release(repo, 'advance-run', second)
    verifier = observe(context, 'advance', 'verify')
    assert tasks(api, base)['child']['status'] == 'PENDING'
    release(repo, 'advance-verify', verifier)
    child = observe(context, 'child', 'run')
    assert tasks(api, base)['advance']['status'] == 'COMPLETED'
    release(repo, 'child-run', child)
    monitor_exit(context, observe(context, 'child', 'verify'))
    table = tasks(api, base)
    for name, item in table.items():
        assert item['status'] == 'COMPLETED' and item['attempt_count'] == 1
        assert item['task_id'] == ids[name] and item['snapshot_commit'] == expected[name][0]
        assert item['base_commit'] == (TIP if name == 'child' else BASE)
        assert item['summary_result'] == 'OK-' + name + '-verify'
    assert table['child']['depends_on'] == [ids['stable'], ids['advance']]
    assert git(repo, 'rev-parse', 'HEAD') == BASE and not (repo / MARKER).exists()
    trace(stream, ids, observed)


def run():
    with sample() as repo:
        digest = hashlib.sha256((repo / MARKER).read_bytes()).hexdigest()
        target = (TIP, git(repo, 'rev-parse', TIP + '^{tree}'), digest)
        git(repo, 'switch', '--quiet', '--detach', BASE)
        expected = dict(stable=(BASE, git(repo, 'rev-parse', 'HEAD^{tree}'), None), advance=target, child=target)
        (repo.parent / 'lb_deps.py').write_text(MODULE, encoding='ascii')
        with daemon(repo) as (_, api, base), channel(api) as stream:
            ids = {}
            for name in expected:
                data = dict(title=name, prompt=name, verify_cmd='python -B -u -m lb_deps verify',
                            depends_on=list(ids.values()) if name == 'child' else [])
                ids[name] = api.post(base + '/tasks', json=data).raise_for_status().json()['task_id']
            config = dict(agent_ids=['agent-1', 'agent-2'], preset_id='custom', auto_fix=False,
                          custom_cmd='python -B -u -m lb_deps run', task_timeout_sec=90, verify_timeout_sec=90)
            api.post(base + '/orchestrator/start', json=config).raise_for_status()
            try:
                sequence((repo, api, base, expected, {}), ids, stream)
            finally:
                api.post(base + '/orchestrator/stop').raise_for_status()


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('assertions required')
    run()
