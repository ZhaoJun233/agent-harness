"""Real Chromium on locally built assets. Never update snapshots."""

import argparse
import json
import os
import re
import subprocess
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from local_daemon import ROOT, daemon, serve, until, workspace


def build(root, origin, folder):
    env = dict(os.environ, VITE_HARNESS_API_URL=origin, VITE_LOCKBAY_API_URL=origin)
    subprocess.run(['node', 'node_modules/vite/bin/vite.js', 'build', '--outDir', folder],
                   cwd=(root / 'frontend').resolve(), env=env, timeout=120, check=True)


def capture(page, folder, title):
    page.evaluate('document.fonts.ready')
    assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')
    page.screenshot(path=folder / f'{title}.png', animations='disabled')
    print('capture', title)


def observe_input(page):
    frames = []
    received = []

    def attach(socket):
        if urlsplit(socket.url).path.endswith('/agent-1'):
            socket.on('framesent', lambda data: frames.append(json.loads(data)))
            socket.on('framereceived', lambda data: received.append(data))

    page.on('websocket', attach)
    return frames, received


def combined_mode(page):
    page.add_init_script(r'''
        window.focusFixture = 0;
        const original = Object.getOwnPropertyDescriptor(MessageEvent.prototype, 'data');
        Object.defineProperty(MessageEvent.prototype, 'data', {...original, get() {
            const payload = original.get.call(this);
            if (!(this.target instanceof WebSocket) || typeof payload !== 'string' ||
                !new URL(this.target.url).pathname.endsWith('/agent-1')) return payload;
            return payload.replaceAll('\x1b[?1004h', () => {
                window.focusFixture++;
                return '\x1b[?1004;2004h';
            });
        }});
    ''')


def exercise(page, repo, folder, api, base):
    expect(page.get_by_text('sample-repo', exact=True).first).to_be_visible(timeout=15000)
    capture(page, folder, 'workspace')
    page.get_by_role('button', name=re.compile('切换右侧检视面板')).click()
    page.get_by_role('button', name=re.compile('^代码\\s*编辑$')).first.click()
    page.get_by_text('sample.txt', exact=True).first.click()
    editor = page.locator('.cm-content').first
    expect(editor).to_contain_text('initial')
    editor.click()
    page.keyboard.press('Control+a')
    page.keyboard.insert_text('edited locally')
    page.keyboard.press('Control+s')
    until(lambda: (repo / 'sample.txt').read_text().strip() == 'edited locally')
    capture(page, folder, 'editor')
    preview(page, folder)
    page.set_viewport_size({'width': 1440, 'height': 900})
    page.get_by_role('button', name=re.compile('^代码\\s*编辑$')).first.click()
    endpoint = base + '/agents/agent-1'
    api.post(endpoint + '/start', json={'preset_id': 'shell', 'use_worktree': False}).raise_for_status()
    try:
        expect(page.get_by_role('button', name='强杀').first).to_be_visible()
        rows = page.locator('.xterm-rows').first
        expect(rows).to_contain_text(re.compile(r'[>$#]'), timeout=15000)
        textarea = page.locator('.xterm-helper-textarea').first
        textarea.focus()
        textarea.blur()
        textarea.focus()
        expect(textarea).to_be_focused()
        capture(page, folder, 'focus')
        page.keyboard.type('echo local735', delay=50)
        page.keyboard.press('Enter')
        output = rows.locator(':scope > div').filter(has_text=re.compile(r'^\s*local735\s*$')).first
        try:
            expect(output).to_be_visible()
        finally:
            print('standalone output', output.is_visible(), 'policy refusal',
                  'Unverified terminal editing sequence' in rows.text_content())
            capture(page, folder, 'after-enter')
        expect(rows).not_to_contain_text('[Policy BLOCKED]')
        capture(page, folder, 'terminal')
        page.keyboard.press('ArrowUp')
        page.keyboard.press('Enter')
        expect(rows).to_contain_text('[Policy BLOCKED] Unverified terminal editing sequence')
        capture(page, folder, 'rejected')
    finally:
        api.post(endpoint + '/kill').raise_for_status()


def preview(page, folder):
    page.get_by_role('button', name=re.compile('^页面\\s*预览$')).first.click()
    with serve(folder / 'fixture') as target:
        address = page.get_by_label('本地预览地址')
        address.fill(target)
        address.press('Enter')
        expect(page.frame_locator('iframe').first.locator('h1')).to_have_text('Loopback sample')
        for width, height in [(1440, 900), (1152, 768)]:
            page.set_viewport_size({'width': width, 'height': height})
            for theme in ('light', 'dark'):
                page.emulate_media(color_scheme=theme)
                expect(page.locator('html')).to_have_attribute('data-theme', theme)
                capture(page, folder, f'preview-{width}-{theme}')


def run(args):
    folder = args.output.resolve()
    if folder.is_relative_to(ROOT):
        raise ValueError('use a fresh output directory outside the repository')
    folder.mkdir(parents=True)
    (folder / 'fixture').mkdir()
    (folder / 'fixture' / 'index.html').write_text('<h1>Loopback sample</h1>')
    with workspace() as repo, daemon(repo, historical=args.historical) as (_, api, base):
        build(args.historical or ROOT, str(api.base_url), folder / 'build')
        with serve(folder / 'build', 5173) as origin, sync_playwright() as engine:
            browser = engine.chromium.launch()
            print('Chromium', browser.version)
            page = browser.new_page(viewport={'width': 1440, 'height': 900}, color_scheme='light')
            page.set_default_timeout(10000)
            page.add_init_script("if (window === top) localStorage.setItem('ah.themeMode', 'system')")
            errors = []
            frames, received = observe_input(page)
            if args.combined:
                combined_mode(page)
            page.on('pageerror', lambda error: errors.append(error.name))
            page.on('console', lambda msg: errors.append(msg.type) if msg.type == 'error' else None)
            page.on('response', lambda res: errors.append((res.status, urlsplit(res.url).path))
                    if res.status >= 400 else None)
            page.route('**/*', lambda route: route.continue_() if urlsplit(route.request.url).hostname
                       == '127.0.0.1' else route.abort())
            if not args.historical:
                token = api.headers['authorization'].split()[1]
                page.add_init_script(f'if(location.origin==={json.dumps(origin)})'
                                     f'window.__LOCKBAY_AUTH__={{token:{json.dumps(token)}}};')
            try:
                page.goto(origin, wait_until='networkidle')
                exercise(page, repo, folder, api, base)
                if args.combined:
                    assert page.evaluate('window.focusFixture') > 0
                assert ''.join(f['data'] for f in frames if f['type'] == 'input') == 'echo local735\r\x1b[A\r'
                assert not errors, errors
            except Exception:
                page.screenshot(path=folder / 'failure.png')
                print(page.locator('body').aria_snapshot()[-2000:])
                raise
            finally:
                wire = ''.join(data for data in received if isinstance(data, str))
                print('incoming DECSET', wire.count('\x1b[?1004h'), 'incoming policy refusal',
                      wire.count('[Policy BLOCKED] Unverified terminal editing sequence'))
                print('block markers', wire.count('[Policy BLOCKED]'), 'edit rejection',
                      wire.count('Unverified terminal editing sequence'))
                print('combined DECSET reads', page.evaluate('window.focusFixture || 0'))
                print('input frames', [frame['data'] for frame in frames if frame['type'] == 'input'])
                print('errors:', errors)
                browser.close()


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('assertions required')
    parser = argparse.ArgumentParser()
    parser.add_argument('output', type=Path)
    parser.add_argument('--historical', type=Path)
    parser.add_argument('--combined', action='store_true')
    run(parser.parse_args())
