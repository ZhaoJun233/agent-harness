from __future__ import annotations

import socket
import sys


def bind_listener(host: str, port: int) -> socket.socket:
    bind_host = "127.0.0.1" if host.lower() == "localhost" else host
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        if sys.platform == "win32":
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        else:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind((bind_host, port))
        sock.listen()
        return sock
    except BaseException:
        sock.close()
        raise
