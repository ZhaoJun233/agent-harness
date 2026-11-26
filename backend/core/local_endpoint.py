DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 18420


def hook_url(port: int) -> str:
    return f"http://{DEFAULT_HOST}:{port}"
