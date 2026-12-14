"""Live Chromium WebSocket lifecycle on a disposable loopback daemon."""

import argparse
import json
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from browser import build, capture
from current_dependencies import sample
from current_screen import TERMINAL, enter
from local_daemon import ROOT, daemon, serve


WATCH = '''
window.channels = {events: [], terminal: []};
window.traces = [];
window.WebSocket = new Proxy(window.WebSocket, {construct(ctor, args) {
    const ws = new ctor(...args);
    const path = new URL(ws.url).pathname;
    const lane = path === '/ws/events' ? 'events' : path.endsWith('/agent-1') ? 'terminal' : null;
    if (!lane) return ws;
    const entries = channels[lane];
    const id = entries.length;
    const item = {ws, text: '', opened: false, closed: null};
    entries.push(item);
    function record(...fields) { traces.push([Math.round(performance.now()), lane, id, ...fields]); }
    ws.addEventListener('open', () => { item.opened = true; record('open'); });
    ws.addEventListener('close', event => {
        item.closed = event.code;
        record('closed', event.code, event.reason, event.wasClean);
    });
    ws.addEventListener('message', event => { if(lane === 'terminal') item.text += event.data; });
    const close = ws.close.bind(ws);
    ws.close = (...values) => {record('requested', ...values); return close(...values);};
    return ws;
}});
'''


@contextmanager
def current_page(folder, api):
    if not __debug__ or folder.is_relative_to(ROOT):
        raise ValueError('assertions and a fresh external folder required')
    folder.mkdir(parents=True)
    build(ROOT, str(api.base_url), folder / 'build')
    with serve(folder / 'build', 5173) as origin, sync_playwright() as engine:
        browser = engine.chromium.launch()
        page = browser.new_page(viewport={'width': 1440, 'height': 900})
        print('Chromium', browser.version)
        page.set_default_timeout(12000)
        errors = []
        page.on('pageerror', lambda err: errors.append(err.name))
        page.on('response', lambda res: errors.append((urlsplit(res.url).path, res.status))
                if res.status >= 400 else None)
        page.route('**/*', lambda route: route.continue_() if urlsplit(route.request.url).hostname
                   == '127.0.0.1' else route.abort())
        token = api.headers['authorization'].split()[1]
        page.add_init_script(f'if(location.origin==={json.dumps(origin)})'
                             f'window.__LOCKBAY_AUTH__={{token:{json.dumps(token)}}};')
        page.add_init_script(WATCH)
        try:
            page.goto(origin, wait_until='networkidle')
            page.wait_for_function('channels.terminal[0]?.opened && channels.events[0]?.opened')
            yield page
            assert not errors, errors
        except Exception:
            page.screenshot(path=folder / 'failure.png')
            raise
        finally:
            print('browser traces ms', page.evaluate('traces'), 'JS/HTTP errors', errors)
            browser.close()


def interrupt(page, lane):
    count = page.evaluate('lane => channels[lane].length', lane)
    page.evaluate('lane => channels[lane].at(-1).ws.send(new Uint8Array([1]))', lane)
    page.wait_for_function('([name, num]) => channels[name][num-1].closed === 1003', arg=[lane, count])
    last = page.evaluate('name => traces.filter(row => row[1]===name).at(-1)', lane)
    assert last[3:6] == ['closed', 1003, 'Text frames only'], last
    return count


def reconnected(page, lane, count):
    page.wait_for_function('([name, num]) => channels[name][num]?.opened', arg=[lane, count])
    assert page.evaluate('name => channels[name].filter(entry=>entry.ws.readyState===1).length', lane) == 1
    history = page.evaluate('name => traces.filter(row=>row[1]===name)', lane)
    assert history[-1][2:] == [count, 'open'] and history[-2][3] == 'closed'
    print(lane, 'close -> open ms', history[-1][0] - history[-2][0])


def streaming(page, api, base, folder):
    agent = base + '/agents/agent-1'
    request = dict(preset_id='custom', custom_cmd='python -B -u -m lb_terminal', use_worktree=False)
    rows = page.locator('.xterm-rows').first
    api.post(agent + '/start', json=request).raise_for_status()
    try:
        expect(rows).to_contain_text('AGENT:agent-1')
        enter(page, 'first')
        expect(rows).to_contain_text('GOT:first')
        reconnected(page, 'terminal', interrupt(page, 'terminal'))
        page.wait_for_function("channels.terminal[1].text.includes('GOT:first')")
        expect(rows).to_contain_text('GOT:first')
        enter(page, 'second')
        expect(rows).to_contain_text('GOT:second')
        text = rows.inner_text()
        assert text.count('GOT:first') == text.count('GOT:second') == 1
        assert text.index('GOT:first') < text.index('GOT:second')
        capture(page, folder, 'after-1003')
        reads = []
        page.on('request', lambda req: reads.append(req.method) if urlsplit(req.url).path == '/api/workspaces' else None)
        index = interrupt(page, 'events')
        reads.clear()
        reconnected(page, 'events', index)
        page.wait_for_function('channels.events.at(-1).opened')
        page.wait_for_timeout(400)
        assert 'GET' in reads, reads
        enter(page, 'end')
        expect(page.get_by_role('button', name='强杀')).to_have_count(0)
        print('terminal replay + fresh output once each, events GET refresh and idle UI')
    finally:
        api.post(agent + '/kill').raise_for_status()


def remount(page, api, base, repo, folder):
    index = interrupt(page, 'events')
    assert api.delete(base).raise_for_status().json()['closed'] is True
    page.wait_for_function('channels.terminal[1].closed === 1000')
    snapshot = api.post('/api/workspaces', json={'repo_root': str(repo)}).raise_for_status().json()
    assert snapshot['active_workspace_id'] == base.split('/')[-1]
    reconnected(page, 'events', index)
    reconnected(page, 'terminal', 2)
    rows = page.locator('.xterm-rows').first
    expect(rows).not_to_contain_text('GOT:first')
    agent = base + '/agents/agent-1'
    request = dict(preset_id='custom', custom_cmd='python -B -u -m lb_terminal', use_worktree=False)
    api.post(agent + '/start', json=request).raise_for_status()
    try:
        expect(rows).to_contain_text('AGENT:agent-1')
        enter(page, 'fresh')
        expect(rows).to_contain_text('GOT:fresh')
        assert 'GOT:first' not in rows.inner_text() and 'GOT:second' not in rows.inner_text()
        capture(page, folder, 'after-1000')
        enter(page, 'end')
        expect(page.get_by_role('button', name='强杀')).to_have_count(0)
    finally:
        api.post(agent + '/kill').raise_for_status()


def teardown(page, api, base, repo, folder):
    name = page.get_by_role('button', name='关闭工作区 sample-repo')
    expect(name).to_be_enabled()
    index = interrupt(page, 'events')
    assert api.delete(base).raise_for_status().json()['closed'] is True
    page.wait_for_function('channels.terminal[2].closed === 1000')
    records = page.evaluate('traces.filter(row=>row[1]==="terminal" && row[2]===2)')
    assert [row[3] for row in records] == ['open', 'closed'], records
    assert records[-1][4:6] == [1000, 'Workspace closed']
    reconnected(page, 'events', index)
    expect(page.locator('.xterm')).to_have_count(0)
    page.wait_for_timeout(1800)
    closed = page.evaluate('channels.terminal.map(item=>item.closed)')
    print('workspace gone, terminal codes including any handshake race', closed)
    assert closed == [1003, 1000, 1000], closed
    capture(page, folder, 'workspace-gone')
    api.post('/api/workspaces', json={'repo_root': str(repo)}).raise_for_status()
    reconnected_id = len(closed)
    page.wait_for_function('num => channels.terminal[num]?.opened', arg=reconnected_id)
    expect(page.locator('.xterm').first).to_be_visible()
    assert 'GOT:first' not in page.locator('.xterm-rows').first.inner_text()
    expect(name).to_be_enabled()
    interrupt(page, 'terminal')
    name.click()
    expect(page.locator('.xterm')).to_have_count(0)
    page.wait_for_timeout(1600)
    assert page.evaluate('channels.terminal.length') == reconnected_id + 1
    assert page.evaluate('channels.terminal.at(-1).ws.readyState') == 3
    print('UI close during 1003 backoff removed pane, no further socket for 1600 ms')


def run(folder):
    with sample() as repo:
        (repo.parent / 'lb_terminal.py').write_text(TERMINAL, encoding='ascii')
        with daemon(repo) as (_, api, base), current_page(folder, api) as page:
            streaming(page, api, base, folder)
            remount(page, api, base, repo, folder)
            teardown(page, api, base, repo, folder)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('output', type=Path)
    run(parser.parse_args().output.resolve())
