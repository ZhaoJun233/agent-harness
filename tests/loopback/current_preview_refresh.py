"""Check ordinary preview reload with native HTTP caching and a loopback origin."""

import argparse
import json
import re
import threading
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from browser import build, capture
from local_daemon import ROOT, daemon, serve, workspace


@contextmanager
def target():
    hits = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            path = urlsplit(self.path).path
            if path not in ('/live', '/cached', '/asset.js'):
                self.send_error(404)
                return
            hits.append(path)
            version = hits.count(path)
            if path == '/asset.js':
                content_type = 'application/javascript'
                body = f'document.querySelector("span").textContent = "asset-{version}";'
            else:
                content_type = 'text/html'
                body = (f'<!doctype html><html><body><h1>{path[1:]}-{version}</h1>'
                        '<span></span><script src="/asset.js"></script></body></html>')
            self.send_response(200)
            self.send_header('Content-Type', content_type)
            self.send_header('Cache-Control', 'no-store' if path == '/live' else 'max-age=600')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body.encode('ascii'))

    with ThreadingHTTPServer(('127.0.0.1', 0), Handler) as server:
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            yield f'http://127.0.0.1:{server.server_port}', hits
        finally:
            server.shutdown()
            worker.join(timeout=4)


def open_tab(page):
    tab = page.locator('[data-inspector-tab="preview"] button').first
    if not page.locator('[data-inspector-tab]').first.is_visible():
        page.get_by_role('button', name=re.compile('切换右侧检视面板')).click()
    if tab.is_visible():
        tab.click()
    else:
        page.get_by_role('button', name='添加检视页签').click()
        page.get_by_role('menuitem', name='页面预览').click()


def observe(page, service, path, hits, folder):
    field = page.get_by_label('本地预览地址')
    field.fill(service + path)
    field.press('Enter')
    frame = page.frame_locator('iframe')
    expect(frame.locator('h1')).to_have_text(path[1:] + '-1')
    expect(frame.locator('span')).to_have_text('asset-1')
    old = page.locator('iframe').element_handle()
    source = old.get_attribute('src')
    capture(page, folder, path[1:] + '-before')
    page.get_by_role('button', name='刷新', exact=True).click()
    page.wait_for_function('old => !old.isConnected', arg=old)
    expect(frame.locator('h1')).to_be_visible()
    expect(frame.locator('span')).to_be_visible()
    assert page.locator('iframe').get_attribute('src') == source
    heading = frame.locator('h1').inner_text()
    asset = frame.locator('span').inner_text()
    print('same-src remount', path, heading, asset, 'origin GETs', hits)
    capture(page, folder, path[1:] + '-after')
    assert heading == f'{path[1:]}-{hits.count(path)}' and asset == f'asset-{hits.count("/asset.js")}'
    assert hits.count(path) == (2 if path == '/live' else 1)
    assert hits.count('/asset.js') == 1
    page.get_by_role('button', name='断开', exact=True).click()
    expect(page.locator('iframe')).to_have_count(0)


def check(browser, api, origin, service, folder):
    page = browser.new_page(viewport={'width': 1440, 'height': 900})
    page.set_default_timeout(12000)
    errors = []
    responses = []

    def record(response):
        path = urlsplit(response.url).path
        if response.status >= 400:
            errors.append((path, response.status))
        if path in ('/live', '/cached', '/asset.js'):
            responses.append((path, response.status, response.headers.get('cache-control')))

    page.on('pageerror', lambda error: errors.append(error.name))
    page.on('response', record)
    token = api.headers['authorization'].split()[1]
    page.add_init_script(f'if(location.origin==={json.dumps(origin)})'
                         f'window.__LOCKBAY_AUTH__={{token:{json.dumps(token)}}};')
    try:
        page.goto(origin, wait_until='networkidle')
        open_tab(page)
        address, hits = service
        for path in ('/live', '/cached'):
            hits.clear()
            observe(page, address, path, hits, folder)
        assert not errors, errors
    except Exception:
        page.screenshot(path=folder / 'failure.png')
        raise
    finally:
        print('preview responses', responses, 'JS/HTTP errors', errors)
        page.context.close()


def run(folder):
    if not __debug__ or folder.is_relative_to(ROOT):
        raise ValueError('assertions and a fresh external folder required')
    folder.mkdir(parents=True)
    with workspace() as repo, daemon(repo) as (_, api, _), target() as service:
        build(ROOT, str(api.base_url), folder / 'build')
        with serve(folder / 'build', 5173) as origin, sync_playwright() as engine:
            browser = engine.chromium.launch(args=['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
                                                   '--no-proxy-server', '--disable-background-networking'])
            print('Chromium', browser.version, 'native cache, no request interception')
            try:
                check(browser, api, origin, service, folder)
            finally:
                browser.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('output', type=Path)
    run(parser.parse_args().output.resolve())
