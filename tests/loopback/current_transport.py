"""Opt-in observations on fresh current daemons. Never launches a historical lane."""

import json
import re
import socket
import subprocess
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from websockets.exceptions import ConnectionClosed
from websockets.sync.client import connect

from local_daemon import ORIGIN, daemon, until, workspace


def channel(api, base=None):
    target = '/ws/events' if not base else '/ws/terminal/' + base.split('/')[-1] + '/agent-1'
    ticket = api.post('/api/auth/ws-ticket').raise_for_status().json()['ticket']
    url = f'ws://127.0.0.1:{api.base_url.port}{target}?ticket={ticket}'
    return connect(url, origin=ORIGIN, proxy=None, open_timeout=5, close_timeout=5)


def close_frame(stream, code, reason):
    try:
        stream.recv(timeout=5)
    except ConnectionClosed as error:
        assert error.rcvd is not None and error.rcvd_then_sent
        print('server CLOSE', error.rcvd.code, error.rcvd.reason)
        assert (error.rcvd.code, error.rcvd.reason) == (code, reason)
    else:
        raise AssertionError('expected a close frame')


def receive(stream, pattern, trace=None):
    deadline, text = time.monotonic() + 10, ''
    while time.monotonic() < deadline:
        chunk = stream.recv(timeout=max(0.01, deadline - time.monotonic()))
        if trace is not None:
            trace.append(chunk)
        text += chunk
        plain = re.sub(r'\x1b\].*?(?:\x07|\x1b\\)', '', text)
        match = re.search(pattern, re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]', '', plain))
        if match:
            return match
    raise TimeoutError(pattern)


def approval(stream, base, stage):
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        event = json.loads(stream.recv(timeout=8))
        if event['type'].startswith('approval_'):
            assert event['type'] == 'approval_' + stage
            assert event['workspace_id'] == base.split('/')[-1]
            return event['payload']
    raise TimeoutError(stage)


def hook(api, repo, command):
    data = {'agent_id': 'agent-1', 'cwd': str(repo), 'command': command}
    return api.build_request('POST', '/api/policy/check', json=data,
                             headers={'X-Lockbay-Client': 'cli-hook'})


def complete(api, request):
    response = api.send(request).raise_for_status()
    return time.monotonic_ns(), response.json()


def concurrent(api, base, repo, stream):
    path = base + '/approvals'
    pending = []
    with ThreadPoolExecutor(max_workers=2) as pool:
        for value in ['false', 'true']:
            command = f'git -c color.ui={value} status'
            future = pool.submit(complete, api, hook(api, repo, command))
            item = approval(stream, base, 'required')
            assert item['command'] == command and item['approved'] is None
            assert item['action_type'] == 'git_config_override' and item['agent_id'] == 'agent-1'
            pending.append((item, future))
        assert pending[0][0]['request_id'] != pending[1][0]['request_id']
        for allowed in [True, False]:
            assert api.get(path).raise_for_status().json() == [item for item, _ in pending]
            assert not any(future.done() for _, future in pending)
            item, future = pending.pop()
            route = path + '/' + item['request_id']
            decision = api.build_request('POST', route, json={'approved': allowed})
            start = time.monotonic_ns()
            ack_time, reply = complete(api, decision)
            check_time, result = future.result(timeout=5)
            assert min(ack_time, check_time) >= start
            assert result['allowed'] is allowed and result['risk_level'] == 'REQUIRES_APPROVAL'
            assert reply == dict(item, approved=allowed) == approval(stream, base, 'resolved')
            assert api.post(route, json={'approved': not allowed}).status_code == 404
            print('decision', allowed, 'ack/check microseconds from dispatch',
                  (ack_time - start) // 1000, (check_time - start) // 1000, 'remaining', len(pending))
        assert api.get(path).raise_for_status().json() == []


def disconnect(api, base, repo, stream):
    path = base + '/approvals'
    request = hook(api, repo, 'git -c color.ui=false status')
    headers = b''.join(key + b': ' + value + b'\r\n' for key, value in request.headers.raw)
    with socket.create_connection(('127.0.0.1', api.base_url.port), timeout=5) as client:
        client.sendall(b'POST /api/policy/check HTTP/1.1\r\n' + headers + b'\r\n' + request.content)
        item = approval(stream, base, 'required')
        assert api.get(path).raise_for_status().json() == [item]
    assert approval(stream, base, 'resolved') == dict(item, approved=False)
    assert api.get(path).raise_for_status().json() == []
    assert api.post(path + '/' + item['request_id'], json={'approved': True}).status_code == 404
    print('disconnect required -> pending -> resolved false -> empty -> late 404')


def partial_edit(api, base, term):
    path = base + '/approvals'
    agent = base + '/agents/agent-1'

    def ready():
        slots = api.get(base + '/agents').raise_for_status().json()['agents']
        return any(row['agent_id'] == 'agent-1' and row['pid'] for row in slots)

    def send(data):
        term.send(json.dumps({'type': 'input', 'data': data}))

    api.post(agent + '/start', json={'use_worktree': False}).raise_for_status()
    try:
        until(ready)
        send('echo preview-unique')
        receive(term, 'echo preview-unique')
        assert api.get(path).raise_for_status().json() == []
        send('\x15cd .\r')
        first, = until(lambda: api.get(path).raise_for_status().json())
        assert first['command'] == 'cd .' and first['action_type'] == 'shell_context'
        reply = api.post(path + '/' + first['request_id'], json={'approved': True})
        assert reply.raise_for_status().json() == dict(first, approved=True)
        send('echo context-check\r')
        second, = until(lambda: api.get(path).raise_for_status().json())
        assert second['command'] == 'echo context-check' and second['action_type'] == 'shell_context'
        assert second['request_id'] != first['request_id'] and second['approved'] is None
    finally:
        killed = api.post(agent + '/kill').raise_for_status().json()['killed']
    assert killed and api.get(path).raise_for_status().json() == []
    print('partial edit -> empty -> cd approval -> distinct next approval -> kill and empty')


def resize_result(repo, trace, snapshot, samples):
    wire = ''.join(trace)
    assert snapshot == wire
    ticks = (repo / 'observed.txt').read_text().splitlines()
    assert len(ticks) == len(samples) and ticks[-1] == '83x27'
    screen = [{'frames': [['recv', 'text', snapshot]], 'cols': 83, 'rows': 27}]
    output = subprocess.run(['node', Path(__file__).with_name('history_screen.cjs')],
                            input=json.dumps(screen), capture_output=True, encoding='utf-8',
                            check=True, timeout=20)
    visible = '\n'.join(json.loads(output.stdout)[0][-1]['rows'])
    tokens = re.findall(r'DIM:(\d+x\d+)', wire)
    painted = re.findall(r'DIM:(\d+x\d+)', visible)
    print('live/replay byte equal, raw DIM tokens', tokens, 'match receive samples', tokens == samples)
    print('actual child measurements', ticks, 'xterm visible', painted)
    assert painted == ticks and visible.count('GOT:hello') == 1


class CurrentTransport(unittest.TestCase):
    def test_resize_probe_and_reconnect(self):
        with workspace() as repo, daemon(repo) as (_, api, base):
            (repo / 'size_probe.py').write_text('''
import os, sys
def size():
    cols, rows = os.get_terminal_size()
    return f'{cols}x{rows}'
print('READY:' + size())
for line in sys.stdin:
    if line.strip() == 'size':
        measurement = size()
        with open('observed.txt', 'a') as file: print(measurement, file=file)
        print('DIM:' + measurement)
    else: print('GOT:' + line.strip())
''', encoding='ascii')
            agent = base + '/agents/agent-1'
            with channel(api, base) as term:
                term.send(json.dumps({'type': 'resize', 'cols': 95, 'rows': 32}))
                term.send(b'binary')
                close_frame(term, 1003, 'Text frames only')
            request = {'preset_id': 'custom', 'custom_cmd': 'python -u size_probe.py', 'use_worktree': False}
            api.post(agent + '/start', json=request).raise_for_status()
            try:
                trace = []
                with channel(api, base) as term:
                    receive(term, 'READY:95x32', trace)
                    term.send(json.dumps({'type': 'resize', 'cols': 83, 'rows': 27}))
                    replies = []
                    for _ in range(10):
                        term.send(json.dumps({'type': 'input', 'data': 'size\r'}))
                        replies.append(receive(term, r'DIM:(\d+x\d+)', trace).group(1))
                        if replies[-1] == '83x27':
                            break
                        time.sleep(0.03)
                    print('one resize 95x32 -> 83x27, size commands', len(replies), 'receive samples', replies)
                    assert replies[-1] == '83x27'
                    term.send(json.dumps({'type': 'input', 'data': 'hello\r'}))
                    receive(term, 'GOT:hello', trace)
                with channel(api, base) as replay:
                    snapshot = replay.recv(timeout=5)
                    print('resize wire', repr(re.sub(r'\x1b\].*?(?:\x07|\x1b\\)', '<OSC>', ''.join(trace))))
                    resize_result(repo, trace, snapshot, replies)
            finally:
                api.post(agent + '/kill').raise_for_status()

    def test_server_close_codes(self):
        with workspace() as repo, daemon(repo) as (_, api, base):
            for lane in [base, None]:
                with channel(api, lane) as stream:
                    if lane:
                        stream.send(json.dumps({'type': 'resize', 'cols': 95, 'rows': 32}))
                    stream.send(b'binary')
                    close_frame(stream, 1003, 'Text frames only')
            with channel(api, base) as stream:
                assert api.delete(base).raise_for_status().json()['closed'] is True
                close_frame(stream, 1000, 'Workspace closed')

    def test_reverse_decisions_and_disconnect(self):
        with workspace() as repo, daemon(repo) as (_, api, base), channel(api) as stream:
            concurrent(api, base, repo, stream)
            disconnect(api, base, repo, stream)

    def test_partial_edit(self):
        with workspace() as repo, daemon(repo) as (_, api, base), channel(api, base) as term:
            partial_edit(api, base, term)

    def test_denial_does_not_shift_shell_redraw(self):
        with workspace() as repo, daemon(repo) as (_, api, base), channel(api, base) as term:
            agent = base + '/agents/agent-1'
            trace = []

            def send(data):
                term.send(json.dumps({'type': 'input', 'data': data}))

            api.post(agent + '/start', json={'use_worktree': False}).raise_for_status()
            try:
                receive(term, r'[>$#]', trace)
                send('echo PREVIOUS_LINE\r')
                receive(term, r'PREVIOUS_LINE\r?\n[^\n]*[>$#]', trace)
                send('git -c color.ui=false status --short\recho DISCARDED\r')
                receive(term, r'\[Policy PAUSED\]', trace)
                send('echo IGNORED > frozen.txt\r')
                send('\x03')
                receive(term, r'\[Policy DENIED\] Command cancelled\.', trace)
                denial = ''.join(trace)
                send('echo AFTER_CANCEL\r')
                receive(term, r'AFTER_CANCEL\r?\n[^\n]*[>$#]', trace)
                with channel(api, base) as replay:
                    snapshot = replay.recv(timeout=5)
                specs = [dict(cols=120, rows=24, frames=[['recv', 'text', text]])
                         for text in (denial, ''.join(trace), snapshot)]
                output = subprocess.run(['node', Path(__file__).with_name('history_screen.cjs')],
                                        input=json.dumps(specs), capture_output=True, encoding='utf-8',
                                        check=True, timeout=20)
                paused, live, replayed = [[line.rstrip() for line in result[-1]['rows']]
                                          for result in json.loads(output.stdout)]
                assert '[Policy DENIED] Command cancelled.' in paused
                assert live == replayed and live.count('PREVIOUS_LINE') == live.count('AFTER_CANCEL') == 1
                assert not any(word in ''.join(live) for word in ('Policy', 'DISCARDED', 'IGNORED'))
                assert not (repo / 'frozen.txt').exists()
                assert api.get(base + '/approvals').raise_for_status().json() == []
            finally:
                api.post(agent + '/kill').raise_for_status()


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('assertions required')
    unittest.main(verbosity=2)
