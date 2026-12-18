"""Windows 实包烟测：隔离数据目录与专属进程树，仅标准库，绝不按进程名杀进程。"""
from __future__ import annotations
import argparse, ctypes, os, shutil, socket, subprocess, tempfile, time, urllib.error, urllib.request, winreg
from ctypes import wintypes
from pathlib import Path
PORT, HOST, ROOT, DEVNULL = 18420, "127.0.0.1", Path(__file__).resolve().parent.parent, subprocess.DEVNULL
U, K, S, N = ctypes.windll.user32, ctypes.windll.kernel32, ctypes.windll.shell32, ctypes.windll.ntdll
P, D, H, BOOL = ctypes.c_void_p, wintypes.DWORD, wintypes.HANDLE, wintypes.BOOL
CB = ctypes.WINFUNCTYPE(BOOL, P, ctypes.c_ssize_t)
def _sig(fn, res, *args): fn.restype, fn.argtypes = res, list(args); return fn
_sig(U.FindWindowW, P, wintypes.LPCWSTR, wintypes.LPCWSTR); _sig(U.GetWindowThreadProcessId, D, P, ctypes.POINTER(D))
_sig(U.EnumWindows, BOOL, CB, ctypes.c_ssize_t); _sig(U.GetWindowTextW, ctypes.c_int, P, wintypes.LPWSTR, ctypes.c_int)
_sig(U.IsWindowVisible, BOOL, P); _sig(U.ShowWindow, BOOL, P, ctypes.c_int)
_sig(U.PostMessageW, BOOL, P, wintypes.UINT, wintypes.WPARAM, ctypes.c_ssize_t); _sig(U.SetCursorPos, BOOL, ctypes.c_int, ctypes.c_int)
_sig(U.mouse_event, None, D, D, D, D, P); _sig(U.keybd_event, None, wintypes.BYTE, wintypes.BYTE, wintypes.BYTE, P)
_sig(S.Shell_NotifyIconGetRect, ctypes.c_long, P, P); _sig(K.OpenProcess, H, D, BOOL, D); _sig(K.CloseHandle, BOOL, H)
_sig(K.GetExitCodeProcess, BOOL, H, ctypes.POINTER(D)); _sig(K.CreateToolhelp32Snapshot, H, D, D); _sig(K.Process32FirstW, BOOL, H, P); _sig(K.Process32NextW, BOOL, H, P)
_sig(N.NtSuspendProcess, ctypes.c_long, H); _sig(N.NtResumeProcess, ctypes.c_long, H)
class _E(ctypes.Structure):
    _fields_ = [("dwSize", D), ("cnt", D), ("pid", D), ("heap", P), ("mod", D), ("thr", D), ("ppid", D), ("pri", ctypes.c_long), ("flags", D), ("name", wintypes.WCHAR * 260)]
class _NII(ctypes.Structure):
    _fields_ = [("cbSize", D), ("hWnd", P), ("uID", wintypes.UINT), ("guidItem", ctypes.c_byte * 16)]
def _procs():
    snap = K.CreateToolhelp32Snapshot(2, 0)
    if not snap or snap == ctypes.c_void_p(-1).value: return {}
    e, out = _E(), {}; e.dwSize = ctypes.sizeof(_E); ok = K.Process32FirstW(snap, ctypes.byref(e))
    while ok: out[e.pid] = e.ppid; ok = K.Process32NextW(snap, ctypes.byref(e))
    K.CloseHandle(snap); return out
def _alive(pid):
    h = K.OpenProcess(0x1000, False, pid)
    if not h: return False
    code = D(); ok = K.GetExitCodeProcess(h, ctypes.byref(code)); K.CloseHandle(h); return bool(ok) and code.value == 259
def _descendants(pid):
    table, found, frontier = _procs(), [], [pid]
    while frontier:
        parent = frontier.pop(); kids = [c for c, p in table.items() if p == parent and c not in found]
        found.extend(kids); frontier.extend(kids)
    return found
def _port_busy():
    with socket.socket() as sock: sock.settimeout(0.3); return sock.connect_ex((HOST, PORT)) == 0
def _wait(pred, timeout, message):
    end = time.time() + timeout
    while time.time() < end:
        value = pred()
        if value: return value
        time.sleep(0.2)
    raise TimeoutError(message)
def _window(pid):
    found = []
    def visit(hwnd, _):
        owner = D(); U.GetWindowThreadProcessId(hwnd, ctypes.byref(owner)); title = ctypes.create_unicode_buffer(256); U.GetWindowTextW(hwnd, title, 256)
        if owner.value == pid and title.value and U.IsWindowVisible(hwnd): found.append(hwnd)
        return True
    U.EnumWindows(CB(visit), 0); return found[0] if found else None
def _ownership(data):
    parts = (data / "daemon.ownership").read_text(encoding="utf-8").split()
    if len(parts) != 6 or parts[0] != "lockbay-ownership-v2": raise RuntimeError(f"invalid ownership: {parts}")
    return int(parts[4]), None if parts[5] == "none" else int(parts[5])
def _token(data):
    tok = (data / "daemon.token").read_text(encoding="utf-8").strip()
    if len(tok) < 16 or any(c not in "0123456789abcdefABCDEF" for c in tok): raise RuntimeError("invalid token")
    return tok
def _http(path, token=None, parent=None, method="GET"):
    headers = {}
    if token: headers = {"Authorization": f"Bearer {token}", "X-Lockbay-Client": "desktop-ui", **({"X-Lockbay-Parent-Pid": str(parent)} if parent is not None else {})}
    req = urllib.request.Request(f"http://{HOST}:{PORT}{path}", headers=headers, method=method); opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=2) as res: return res.status, res.read(65536)
    except urllib.error.HTTPError as err: return err.code, err.read(4096)
def _wait_ready(data, pid, managed):
    _wait(lambda: _window(pid), 20, "main window missing"); _wait(lambda: (data / "daemon.ownership").is_file() and (data / "daemon.token").is_file(), 20, "ownership missing")
    dpid, parent = _ownership(data); token = _token(data); assert _alive(dpid), "daemon dead at ready"; assert parent == (pid if managed else None), f"daemon parent mismatch: {parent}"
    st, body = _http("/api/health"); assert st == 200 and b"lockbay" in body, f"health {st}"; st, _ = _http("/api/auth/ws-ticket", token, pid if managed else None, method="POST"); assert st == 200, f"auth {st}"
    return dpid
def _ro_cwd(path):
    subprocess.run(["icacls", str(path), "/deny", "*S-1-1-0:(OI)(CI)(W)"], check=True, stdout=DEVNULL, stderr=DEVNULL)
    try: (path / "write-probe").write_text("x", encoding="utf-8"); raise RuntimeError("read-only cwd is writable")
    except OSError: return
def _prepare(name):
    base = Path(tempfile.mkdtemp(prefix=f"lockbay-smoke-{name}-")); data, cwd, pids = base / "data", base / "cwd", []
    data.mkdir(); cwd.mkdir(); _ro_cwd(cwd); env = os.environ.copy(); env["LOCKBAY_DATA_DIR"] = str(data); env.pop("LOCKBAY_WORKSPACE", None); env.pop("HARNESS_WORKSPACE", None)
    return base, data, cwd, env, pids
def _launch(exe, cwd, env, *args):
    return subprocess.Popen([str(exe), *args], cwd=str(cwd), env=env, stdout=DEVNULL, stderr=DEVNULL,
                            creationflags=subprocess.CREATE_NEW_PROCESS_GROUP)
def _kill(pid):
    if _alive(pid): subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], stdout=DEVNULL, stderr=DEVNULL)
def _finish(base, cwd, pids):
    for pid in pids: _kill(pid)
    subprocess.run(["icacls", str(cwd), "/remove:d", "*S-1-1-0", "/T", "/C"], stdout=DEVNULL, stderr=DEVNULL); shutil.rmtree(base, ignore_errors=True)
def _drive(fn, name, exe, *extra):
    base, data, cwd, env, pids = _prepare(name); ctx = (base, data, cwd, env, pids)
    try: fn(ctx, exe, *extra)
    finally: _finish(base, cwd, pids)
def _suspend(pid, resume=False):
    h = K.OpenProcess(0x0800, False, pid)
    if not h: raise RuntimeError("cannot open daemon for suspend")
    try: (N.NtResumeProcess if resume else N.NtSuspendProcess)(h)
    finally: K.CloseHandle(h)
def _tray_quit(pid):
    hwnd = U.FindWindowW("tray_icon_app", None)
    if not hwnd: raise RuntimeError("tray_icon_app window not found")
    owner = D(); U.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
    if owner.value != pid: raise RuntimeError("tray window belongs to unexpected process")
    nii, rect = _NII(), wintypes.RECT(); nii.cbSize, nii.hWnd = ctypes.sizeof(_NII), hwnd
    for uid in range(1, 8):
        nii.uID = uid
        if S.Shell_NotifyIconGetRect(ctypes.byref(nii), ctypes.byref(rect)) == 0: break
    else: raise RuntimeError("tray icon rect unavailable")
    U.SetCursorPos((rect.left + rect.right) // 2, (rect.top + rect.bottom) // 2); U.mouse_event(0x0008, 0, 0, 0, None); U.mouse_event(0x0010, 0, 0, 0, None); time.sleep(0.5)
    for key in (0x23, 0x0D): U.keybd_event(key, 0, 0, None); U.keybd_event(key, 0, 2, None); time.sleep(0.2)
def _case_lifecycle(ctx, exe, _daemon=None):
    base, data, cwd, env, pids = ctx
    desk = _launch(exe, cwd, env); pids.append(desk.pid); dpid = _wait_ready(data, desk.pid, True); pids.append(dpid)
    hwnd = _window(desk.pid); U.ShowWindow(hwnd, 0); second = _launch(exe, cwd, env)
    _wait(lambda: second.poll() is not None, 15, "second instance did not exit"); assert second.returncode == 0
    _wait(lambda: U.IsWindowVisible(hwnd), 10, "second instance did not restore window"); assert _alive(desk.pid)
    U.ShowWindow(hwnd, 0); time.sleep(1.2); assert _alive(desk.pid) and _port_busy() and _ownership(data)[0] == dpid, "hidden window not alive"
    _suspend(dpid); U.PostMessageW(hwnd, 0x0010, 0, 0); time.sleep(2.0); assert _alive(desk.pid) and _window(desk.pid), "window destroyed despite failed stop confirmation"
    _suspend(dpid, True); desk.kill(); desk.wait(timeout=10); _wait(lambda: not _alive(dpid), 15, "watchdog did not reap daemon after parent death")
    _wait(lambda: not _port_busy(), 10, "port not released after parent death"); assert not _descendants(desk.pid), "orphan descendant after parent death"
def _case_natural_exit(ctx, exe, _daemon=None):
    base, data, cwd, env, pids = ctx
    desk = _launch(exe, cwd, env); pids.append(desk.pid); dpid = _wait_ready(data, desk.pid, True); pids.append(dpid)
    time.sleep(2.0); U.PostMessageW(_window(desk.pid), 0x0010, 0, 0)
    _wait(lambda: desk.poll() is not None, 25, "app did not exit on natural close")
    _wait(lambda: not _alive(dpid), 15, "managed daemon not gracefully stopped")
    _wait(lambda: not _port_busy(), 10, "port remained busy after natural exit")
    assert not _descendants(desk.pid), "orphan descendant after natural exit"
def _case_tray_quit(ctx, exe, _daemon=None):
    base, data, cwd, env, pids = ctx
    desk = _launch(exe, cwd, env); pids.append(desk.pid); dpid = _wait_ready(data, desk.pid, True); pids.append(dpid)
    time.sleep(2.0); _tray_quit(desk.pid)
    _wait(lambda: desk.poll() is not None, 25, "tray quit did not close app via unified event")
    _wait(lambda: not _alive(dpid), 15, "managed daemon not stopped after tray quit")
    assert not _descendants(desk.pid), "orphan descendant after tray quit"
def _case_external_reuse(ctx, exe, daemon_exe):
    base, data, cwd, env, pids = ctx
    daemon = _launch(daemon_exe, base, env, "--host", HOST, "--port", str(PORT), "--data-dir", str(data)); pids.append(daemon.pid)
    _wait(lambda: (data / "daemon.ownership").is_file() and (data / "daemon.token").is_file(), 20, "external daemon not ready")
    owner_pid, parent = _ownership(data); assert parent is None and owner_pid == daemon.pid, "external ownership unexpected"
    app = _launch(exe, cwd, env); pids.append(app.pid); _wait_ready(data, app.pid, False); time.sleep(2.0)
    U.PostMessageW(_window(app.pid), 0x0010, 0, 0)
    _wait(lambda: app.poll() is not None, 25, "app with external daemon did not exit"); time.sleep(1.0)
    assert _alive(daemon.pid) and _port_busy() and _ownership(data)[0] == daemon.pid, "external daemon was killed"
    assert not _descendants(app.pid), "orphan descendant with external daemon"
def _case_zero_orphans(ctx, exe, _daemon=None):
    base, data, cwd, env, pids = ctx
    for _ in range(2):
        desk = _launch(exe, cwd, env); pids.append(desk.pid); dpid = _wait_ready(data, desk.pid, True); pids.append(dpid)
        desk.kill(); desk.wait(timeout=10)
        _wait(lambda: not _alive(dpid), 15, "rapid teardown left daemon orphan")
        _wait(lambda: not _port_busy(), 10, "rapid teardown left port busy")
        assert not _descendants(desk.pid), "rapid teardown left orphan descendant"
def _reg(key, name):
    try: return str(winreg.QueryValueEx(key, name)[0])
    except OSError: return ""
def _locate_desktop(mode, binary):
    if binary: path = Path(binary); assert path.is_file(), f"binary not found: {path}"; return path
    if mode == "no-bundle":
        for rel in ("src-tauri/target/release/lockbay-desktop.exe", "src-tauri/target/debug/lockbay-desktop.exe"):
            if (ROOT / rel).is_file(): return ROOT / rel
        raise RuntimeError("no-bundle binary not found; build it or pass --binary")
    folders = []
    for hive, sub in ((hi, s) for hi in (winreg.HKEY_LOCAL_MACHINE, winreg.HKEY_CURRENT_USER) for s in (r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall", r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall")):
        try: key = winreg.OpenKey(hive, sub)
        except OSError: continue
        with key:
            for idx in range(winreg.QueryInfoKey(key)[0]):
                try:
                    name = winreg.EnumKey(key, idx)
                    with winreg.OpenKey(key, name) as item:
                        disp, loc, uninst = _reg(item, "DisplayName"), _reg(item, "InstallLocation"), _reg(item, "UninstallString").strip('"')
                    if "lockbay" in f"{disp} {name}".lower(): folders += [Path(v) for v in (loc, str(Path(uninst).parent) if uninst else "") if v]
                except OSError: pass
    local = Path(os.environ.get("LOCALAPPDATA", "")); folders += [local / "Programs" / "lockbay-desktop", local / "lockbay-desktop"]
    for folder in folders:
        if folder.is_dir():
            path = next(folder.rglob("lockbay-desktop.exe"), None)
            if path: return path
    raise RuntimeError("installed lockbay-desktop.exe not found by package name")
def _locate_daemon(exe):
    for folder in (exe.parent, ROOT / "src-tauri" / "binaries", ROOT / "target" / "release", ROOT / "target" / "debug"):
        if folder.is_dir():
            for path in sorted(folder.glob("lockbayd*.exe")): return path
    raise RuntimeError("lockbayd binary not found")
def main():
    parser = argparse.ArgumentParser(description=__doc__); parser.add_argument("--mode", choices=["no-bundle", "installed", "all"], default="all"); parser.add_argument("--binary", default=""); args = parser.parse_args()
    assert os.name == "nt", "smoke_desktop_bundle.py requires Windows"
    cases = (("lifecycle", _case_lifecycle), ("natural", _case_natural_exit), ("tray", _case_tray_quit), ("external", _case_external_reuse), ("rapid", _case_zero_orphans))
    for mode in (["no-bundle", "installed"] if args.mode == "all" else [args.mode]):
        if _port_busy(): raise SystemExit(f"[ABORT] port {PORT} busy; refusing to touch existing processes")
        exe = _locate_desktop(mode, args.binary); daemon_exe = _locate_daemon(exe); print(f"==> mode={mode} exe={exe} daemon={daemon_exe}")
        for name, case in cases:
            if _port_busy(): raise SystemExit(f"[ABORT] port {PORT} busy before {name}")
            print(f"[RUN] {mode}:{name}"); _drive(case, name, exe, daemon_exe); assert not _port_busy(), f"{name} left port {PORT} busy"; print(f"[PASS] {mode}:{name}")
        print(f"[OK] {mode} bundle smoke passed")
if __name__ == "__main__": main()
