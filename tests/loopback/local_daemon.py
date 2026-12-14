"""Isolated loopback daemon and disposable workspace for opt-in system tests."""

import os
import queue
import re
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import contextmanager
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parents[2]
EXE = 'lockbayd.exe' if os.name == 'nt' else 'lockbayd'
ORIGIN = 'http://127.0.0.1:5173'


def until(check, seconds=10):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(0.05)
    raise TimeoutError(f'condition not met in {seconds}s: {check}')


@contextmanager
def process(command, **options):
    child = subprocess.Popen(command, **options)
    try:
        yield child
    finally:
        if child.poll() is None:
            child.kill()
        child.wait(timeout=8)
        for pipe in (child.stdin, child.stdout, child.stderr):
            if pipe:
                pipe.close()


@contextmanager
def workspace():
    with tempfile.TemporaryDirectory(prefix='lb-test-') as temp:
        repo = Path(temp) / 'sample-repo'
        repo.mkdir()
        subprocess.run(['git', 'init', '-q', '-b', 'main'], cwd=repo, check=True)
        (repo / 'sample.txt').write_text('initial\n', encoding='utf-8')
        yield repo


@contextmanager
def daemon(repo, owner=None, historical=None, memory=False, desktop=False, *, restart=False, meter_key=None,
           managed=False):
    data = repo.parent / 'state'
    if restart:
        assert not historical and not memory and (data / 'audit.db').is_file()
    else:
        data.mkdir(mode=0o700)
    if memory:
        (data / 'config.toml').write_text('version = 1\nmemory_enabled = true\n')
    binary = (historical or ROOT) / 'target' / 'debug' / EXE
    args = [binary, '--port', '0', '--workspace', repo, '--data-dir', data, '--allow-dev-origin']
    if owner:
        args.extend(['--ephemeral-parent-pid', str(owner)])
    if historical:
        if historical.resolve() == ROOT:
            raise ValueError('use a separate historical export')
        args.append('--compat-no-auth')
    env = dict(os.environ, PATH=str(Path(sys.executable).parent) + os.pathsep + os.environ['PATH'])
    options = {}
    if managed:
        assert meter_key is not None
        args.append('--managed-gateway')
    if meter_key is not None:
        assert not historical and not desktop and len(meter_key) == 64
        args.append('--meter-key-stdin')
        options['stdin'] = subprocess.PIPE
    if desktop:
        assert not historical and not owner and os.name == 'nt'
        args[2] = '18420'
        startup = subprocess.STARTUPINFO()
        startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        startup.wShowWindow = subprocess.SW_HIDE
        options = dict(creationflags=subprocess.CREATE_NEW_CONSOLE, startupinfo=startup,
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
    with process(args, cwd=repo, env=env, stderr=subprocess.PIPE, **options) as server:
        if meter_key is not None:
            server.stdin.write(meter_key.encode('ascii'))
            server.stdin.close()
        lines = queue.SimpleQueue()
        threading.Thread(target=lambda: lines.put(server.stderr.readline()), daemon=True).start()
        banner = lines.get(timeout=20).decode().strip()
        match = re.fullmatch(r'lockbayd listening on (http://127\.0\.0\.1:\d+)', banner)
        if not match:
            raise RuntimeError(banner)
        headers = {'X-Harness-Client': 'desktop-ui'}
        if not historical:
            token = (data / 'daemon.token').read_text().strip()
            headers = {'X-Lockbay-Client': 'desktop-ui', 'Authorization': f'Bearer {token}'}
        with httpx.Client(base_url=match[1], headers=headers, trust_env=False, timeout=12) as api:
            ws = api.get('/api/health').raise_for_status().json()['active_workspace_id']
            yield server, api, f'/api/workspaces/{ws}'


@contextmanager
def serve(folder, port=0):
    from functools import partial
    from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

    class QuietHandler(SimpleHTTPRequestHandler):
        def log_message(self, *args):
            pass

    with ThreadingHTTPServer(('127.0.0.1', port), partial(QuietHandler, directory=folder)) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f'http://127.0.0.1:{server.server_port}'
        finally:
            server.shutdown()
            thread.join(timeout=4)
