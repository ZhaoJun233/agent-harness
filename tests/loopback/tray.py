"""Select Quit from the native tray menu of the spawned Windows client only."""

import ctypes
from ctypes import wintypes

from local_daemon import until


def owned_window(client, name):
    user = ctypes.windll.user32
    found = []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def collect(hwnd, _):
        owner = wintypes.DWORD()
        user.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value == client.pid:
            label = ctypes.create_unicode_buffer(128)
            user.GetClassNameW(hwnd, label, len(label))
            if label.value == name:
                found.append(hwnd)
        return True

    user.EnumWindows(collect, 0)
    assert client.poll() is None and len(found) <= 1, found
    return found[0] if found else None


def quit_tray(client):
    user = ctypes.windll.user32
    tray = until(lambda: owned_window(client, 'tray_icon_app'))
    assert user.PostMessageW(tray, 6002, 0, 0x0205)
    popup = until(lambda: owned_window(client, '#32768'), 4)
    user.SendMessageW.restype = wintypes.LPARAM
    menu = wintypes.HMENU(user.SendMessageW(popup, 0x01E1, 0, 0))
    assert menu.value and user.GetMenuItemCount(menu) == 3
    label = ctypes.create_unicode_buffer(128)
    assert user.GetMenuStringW(menu, 2, label, len(label), 0x0400)
    assert label.value.replace('&', '').strip() == '退出桌面端', label.value
    command = user.GetMenuItemID(menu, 2)
    assert 0 < command < 65536 and owned_window(client, 'tray_icon_app') == tray
    print('native tray', client.pid, label.value, command, flush=True)
    state = user.GetMenuState(menu, 2, 0x0400)
    assert state != -1 and not state & 0x0003
    assert owned_window(client, '#32768') == popup
    assert user.PostMessageW(tray, 0x001F, 0, 0)
    until(lambda: not user.IsWindowVisible(popup), 3)
    assert owned_window(client, 'tray_icon_app') == tray
    assert user.PostMessageW(tray, 0x0111, command, 0)
    assert client.wait(timeout=8) == 0
    print('tray menu WM_COMMAND: desktop exited 0', flush=True)
