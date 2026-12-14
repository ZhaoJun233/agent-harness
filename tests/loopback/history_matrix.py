"""Observe both historical loopback lanes from their exported backend venv."""

import collections
import json
import os
import re
import sys
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import urlsplit

import httpx
import pytest
from websockets.asyncio.client import ClientConnection
import history_values as values

sys.path[:0] = [str(Path.cwd()), str(Path.cwd().parent / 'scripts')]
from tests import lockbay_servers

listeners = {}
matrix = collections.defaultdict(lambda: collections.defaultdict(set))
streams = []
original_http = httpx.AsyncClient.send
original_send = ClientConnection.send
original_recv = ClientConnection.recv


def listen(factory, lane):
    @asynccontextmanager
    async def tracked(*args, **kwargs):
        async with factory(*args, **kwargs) as origin:
            listeners[urlsplit(origin).netloc] = lane
            try:
                yield origin
            finally:
                del listeners[urlsplit(origin).netloc]
    return tracked


def route(path):
    path = re.sub(r'(/workspaces/)[^/]+', r'\1{ws_id}', path)
    path = re.sub(r'(/(?:worktrees|agents|approvals)/)[^/]+', r'\1{id}', path)
    path = re.sub(r'(/tasks/)[^/]+', r'\1{task_id}', path)
    path = re.sub(r'(/sessions/)[^/]+', r'\1{session_id}', path)
    return path.rstrip('/')


def shape(value):
    if isinstance(value, dict):
        return {key: shape(item) for key, item in sorted(value.items())}
    if isinstance(value, list):
        variants = {json.dumps(shape(item), sort_keys=True) for item in value}
        return [json.loads(item) for item in sorted(variants)]
    if value is None or isinstance(value, bool):
        return value
    return type(value).__name__


def headers(items):
    return {name.lower(): value if name.lower() in (
        'content-type', 'x-harness-client', 'upgrade', 'connection', 'cache-control',
        'access-control-allow-origin', 'vary', 'sec-websocket-version') else 'present'
            for name, value in items.items()}


def record(key, lane, data):
    matrix[key][lane].add(json.dumps(data, sort_keys=True, separators=(',', ':')))


async def http(client, request, *args, **kwargs):
    response = await original_http(client, request, *args, **kwargs)
    lane = listeners.get(request.url.netloc.decode())
    if not lane or not request.url.path.startswith('/api/'):
        return response
    values.add(lane, request.method + ' ' + route(request.url.path), {
        'status': response.status_code, 'path': request.url.path,
        'query': request.url.params.multi_items(), 'in': values.wire_headers(request.headers),
        'out': values.wire_headers(response.headers), 'request': values.decode(request.content),
        'response': values.decode(response.content)})
    try:
        body = shape(json.loads(request.content)) if request.content else 'absent'
    except (ValueError, httpx.RequestNotRead):
        body = 'invalid-or-stream'
    try:
        payload = response.json()
        result = shape(payload)
        if response.is_error and isinstance(payload, dict) and 'code' in payload:
            result['code'] = payload['code']
    except (ValueError, httpx.ResponseNotRead):
        result = 'non-json'
    record(request.method + ' ' + route(request.url.path), lane, {
        'status': response.status_code, 'request': body, 'response': result,
        'query': sorted(request.url.params.keys()), 'in': headers(request.headers),
        'out': headers(response.headers)})
    return response


def frame(socket, direction, data):
    if not socket.request:
        return
    lane = listeners.get(socket.request.headers['Host'])
    path = urlsplit(socket.request.path).path
    if not lane or not path.startswith('/ws/'):
        return
    key = 'WS ' + ('/ws/terminal/{ws_id}/{id}' if path.startswith('/ws/terminal/') else path)
    if not hasattr(socket, '_matrix_stream'):
        socket._matrix_stream = []
        socket._matrix_frames = []
        values.add(lane, key, {'status': socket.response.status_code,
                              'path': socket.request.path, 'frames': socket._matrix_frames,
                              'in': values.wire_headers(socket.request.headers),
                              'out': values.wire_headers(socket.response.headers)})
        streams.append((lane, key, socket._matrix_stream))
        record(key, lane, {'status': socket.response.status_code,
                           'in': headers(socket.request.headers), 'out': headers(socket.response.headers)})
    name = 'binary' if isinstance(data, bytes) else 'text'
    detail = None
    if direction == 'send' or path == '/ws/events':
        try:
            obj = json.loads(data)
            if isinstance(obj, dict):
                name = obj.get('type', 'unknown')
                detail = shape(obj)
        except (ValueError, TypeError):
            pass
    socket._matrix_stream.append(direction + ':' + name)
    socket._matrix_frames.append([direction, name, values.decode(data) if detail else data])
    record(key, lane, {'direction': direction, 'type': name, 'fields': detail})


async def send(socket, data, *args, **kwargs):
    await original_send(socket, data, *args, **kwargs)
    frame(socket, 'send', data)


async def recv(socket, *args, **kwargs):
    data = await original_recv(socket, *args, **kwargs)
    frame(socket, 'recv', data)
    return data


def signatures(rows):
    result = set()
    for row in rows:
        data = json.loads(row)
        output = data.pop('out', {})
        if output:
            data['media'] = output.get('content-type')
        result.add(json.dumps(data, sort_keys=True))
    return result


def report():
    missing = []
    probes = set()
    changed = []
    for key, lanes in sorted(matrix.items()):
        left, right = lanes['python'], lanes['rust']
        if not left or not right:
            missing.append(key)
        if key in {'POST /api/workspaces/{ws_id}/tasks/{task_id}/' + action
                   for action in ('claim', 'cancel')}:
            assert {json.loads(row)['status'] for row in left | right} == {404}
            probes.add(key)
        if signatures(left) != signatures(right):
            changed.append(key)
        print(key, len(left), len(right), 'common', len(left & right))
        for label, rows in [('both', left & right), ('python', left - right), ('rust', right - left)]:
            for row in sorted(rows):
                print(' ', label, row)
    for lane, key, frames in streams:
        print('ORDER', lane, key, *frames)
    ws = sum(key.startswith('WS ') for key in matrix)
    rest = len(matrix) - ws - len(probes)
    print('REST', rest, 'WS', ws, '404 probes', sorted(probes), 'missing lanes', missing)
    print('request/status/media/body differences', changed)
    return not missing and not changed and rest == 33 and ws == 2 and len(probes) == 2


if __name__ == '__main__':
    if not __debug__ or not (Path.cwd() / 'tests/lockbay_servers.py').exists():
        raise RuntimeError('historical backend with assertions required')
    lockbay_servers.python_server = listen(lockbay_servers.python_server, 'python')
    lockbay_servers.rust_server = listen(lockbay_servers.rust_server, 'rust')
    httpx.AsyncClient.send = http
    ClientConnection.send = send
    ClientConnection.recv = recv
    code = pytest.main(['-q', '-p', 'no:cacheprovider', *sys.argv[1:]])
    complete = report()
    equal = values.compare()
    if output := os.getenv('LOCKBAY_HISTORY_CAPTURE'):
        values.save(output)
    raise SystemExit(code or int(not complete or not equal))
