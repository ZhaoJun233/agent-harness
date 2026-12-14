"""Windows Tauri dev client, private WebView2 profile, resident lockbayd."""

import ctypes
import os
import subprocess
import sys
import time
from ctypes import wintypes

import psutil
from playwright.sync_api import sync_playwright

from browser import build
from local_daemon import ROOT, daemon, process, serve, until, workspace
from process_tree import TREE, start_tree
from tray import quit_tray


def interrupt(pid):
    kernel = ctypes.windll.kernel32
    kernel.FreeConsole()
    if not kernel.AttachConsole(pid):
        raise ctypes.WinError()
    members = (wintypes.DWORD * 8)()
    count = kernel.GetConsoleProcessList(members, len(members))
    if count != 2 or set(members[:count]) != {pid, os.getpid()}:
        raise RuntimeError('refusing to interrupt a shared console')
    if not kernel.SetConsoleCtrlHandler(None, True) or not kernel.GenerateConsoleCtrlEvent(0, 0):
        raise ctypes.WinError()
    time.sleep(0.25)


def close_window(pid):
    user = ctypes.windll.user32
    handles = []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def collect(hwnd, _):
        owner = wintypes.DWORD()
        user.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value != pid or not user.IsWindowVisible(hwnd):
            return True
        title = ctypes.create_unicode_buffer(256)
        user.GetWindowTextW(hwnd, title, len(title))
        rect = wintypes.RECT()
        if (title.value == 'Lockbay' and user.GetWindowRect(hwnd, ctypes.byref(rect))
                and rect.right - rect.left >= 640 and rect.bottom - rect.top >= 400):
            handles.append(hwnd)
        return True

    user.EnumWindows(collect, 0)
    assert len(handles) == 1, len(handles)
    assert user.PostMessageW(handles[0], 0x0010, 0, 0)
    return handles[0]


def connections(pid):
    clients = []
    for child in psutil.Process(pid).children(recursive=True):
        try:
            if child.name().lower() == 'msedgewebview2.exe':
                clients.extend(conn.laddr.port for conn in child.net_connections('tcp4')
                               if conn.status == 'ESTABLISHED' and conn.raddr == ('127.0.0.1', 18420))
        except psutil.NoSuchProcess:
            continue
    return clients if len(clients) >= 2 else None


def webview_port(pid):
    ports = set()
    for child in psutil.Process(pid).children(recursive=True):
        try:
            if child.name().lower() == 'msedgewebview2.exe':
                ports.update(conn.laddr.port for conn in child.net_connections('tcp4')
                             if conn.status == 'LISTEN' and conn.laddr.ip == '127.0.0.1')
        except psutil.NoSuchProcess:
            continue
    return ports.pop() if len(ports) == 1 else None


def exercise(repo):
    folder = repo.parent
    with daemon(repo, desktop=True) as (server, api, base):
        assert str(api.base_url) == 'http://127.0.0.1:18420'
        build(ROOT, str(api.base_url), folder / 'assets')
        tree = start_tree(repo, api, base)
        desktop = ROOT / 'src-tauri/target/debug/lockbay-desktop.exe'
        env = dict(os.environ, LOCKBAY_DATA_DIR=str(folder / 'state'),
                   WEBVIEW2_USER_DATA_FOLDER=str(folder / 'webview'),
                   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS='--remote-debugging-port=0 --disable-background-networking '
                   '--host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"')
        with serve(folder / 'assets', 5173), process([desktop], cwd=repo, env=env) as client:
            ports = until(lambda: connections(client.pid), 15)
            time.sleep(1)
            assert set(ports).intersection(connections(client.pid) or [])
            print('WebView2 connected', client.pid, ports, 'daemon', server.pid, flush=True)
            port = until(lambda: webview_port(client.pid))
            with sync_playwright() as engine:
                browser = engine.chromium.connect_over_cdp(f'http://127.0.0.1:{port}', timeout=5000)
                pages = [page for context in browser.contexts for page in context.pages
                         if page.url.startswith('http://127.0.0.1:5173/')]
                assert len(pages) == 1
                window = close_window(client.pid)
                pages[0].locator('[data-close-window-only]').click(timeout=5000)
                until(lambda: not ctypes.windll.user32.IsWindowVisible(window))
                assert client.poll() is None and all(child.is_running() for child in tree)
                print('background choice hid real window, tree alive', flush=True)
            if sys.argv[1:] == ['--tray']:
                quit_tray(client)
            else:
                client.kill()
                assert client.wait(timeout=8) != 0
            until(lambda: not any(conn.raddr and conn.raddr.port in ports
                                 and conn.status == 'ESTABLISHED'
                                 for conn in psutil.Process(server.pid).net_connections('tcp4')))
        time.sleep(1)
        assert server.poll() is None and all(child.is_running() for child in tree)
        slots = api.get(base + '/agents').raise_for_status().json()['agents']
        assert any(slot['pid'] == tree[0].pid for slot in slots)
        print('desktop detached, still resident', [child.pid for child in tree], flush=True)
        api.close()
        subprocess.run([sys.executable, '-B', __file__], input=str(server.pid), text=True,
                       env=dict(os.environ, LB_TEST_INTERRUPT='1'), check=True, timeout=5)
        assert server.wait(timeout=10) == 0
        until(lambda: not any(child.is_running() for child in tree))
        print('private Ctrl+C: daemon exited 0, all descendants gone')


if __name__ == '__main__':
    if not __debug__ or os.name != 'nt':
        raise RuntimeError('Windows with assertions required')
    if os.environ.get('LB_TEST_INTERRUPT') == '1':
        target = int(sys.stdin.read())
        assert psutil.Process(target).ppid() == os.getppid()
        assert psutil.Process(target).name() == 'lockbayd.exe'
        interrupt(target)
    else:
        if not ctypes.windll.kernel32.SetConsoleCtrlHandler(None, False):
            raise ctypes.WinError()
        with workspace() as sample:
            (sample / 'tree.py').write_text(TREE, encoding='ascii')
            try:
                exercise(sample)
            finally:
                (sample / 'cleanup').touch()
