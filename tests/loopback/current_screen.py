"""Local Chromium observations for current terminal and task clients, no baseline writes."""

import argparse
import json
import os
import re
import subprocess
import tempfile
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from browser import build, capture, observe_input
from local_daemon import ROOT, daemon, serve, until


TERMINAL = r'''
import os, sys
print('READY:screen')
print('AGENT:' + os.environ['LOCKBAY_AGENT_ID'])
for line in sys.stdin:
    if line.strip() == 'end': break
    if line.strip() == 'title':
        print('\x1b]0;LB-title-fixture\x07TITLE-SENT')
    elif line.strip() == 'size':
        cols, rows = os.get_terminal_size()
        print(f'DIM:{cols}x{rows}')
    else: print('GOT:' + line.strip())
'''
RUNNER = '''
from pathlib import Path
import os
prompt = Path(os.environ['LOCKBAY_PROMPT_FILE']).read_text(encoding='utf-8')
folder = Path(__file__).parent
number = 2 if (folder / 'prompt1').exists() else 1
(folder / f'prompt{number}').write_text(prompt, encoding='utf-8')
print('RAN:' + str(number))
'''
VERIFY = '''
from pathlib import Path
ok = Path(__file__).with_name('prompt2').exists()
print('VERIFY-OK' if ok else 'VERIFY-RETRY')
raise SystemExit(0 if ok else 1)
'''


def enter(page, text):
    page.locator('.xterm-helper-textarea').first.focus()
    page.keyboard.type(text)
    page.keyboard.press('Enter')


def dimensions(page, rows, sent, focus):
    def sizes():
        return [(item['cols'], item['rows']) for item in sent if item['type'] == 'resize']

    initial = sizes()[-1]
    page.set_viewport_size({'width': 1250, 'height': 820})
    def resized():
        page.wait_for_timeout(25)
        return sizes()[-1] != initial

    until(resized)
    target = sizes()[-1]
    replies = []
    for attempt in range(5):
        enter(page, 'size')
        output = rows.locator(':scope > div').filter(has_text=re.compile(r'DIM:\d+x\d+'))
        expect(output).to_have_count(attempt + 1)
        replies.append(tuple(map(int, re.findall(r'\d+', output.last.inner_text()))))
        if replies[-1] == target:
            break
        page.wait_for_timeout(30)
    print('browser resize frames', sizes(), 'probe responses', replies)
    assert replies[-1] == target == sizes()[-1]
    enter(page, 'hello')
    expect(rows).to_contain_text('GOT:hello')
    inputs = ''.join(item['data'] for item in sent if item['type'] == 'input')
    print('PTY inputs', repr(inputs))
    assert inputs == focus + 'title\r' + 'size\r' * len(replies) + 'hello\r'


def terminal(page, api, base, folder, wire):
    sent, received = wire
    rows = page.locator('.xterm-rows').first
    header = page.locator('button[title*="双击重命名"]').first
    agent = base + '/agents/agent-1'
    request = {'preset_id': 'custom', 'custom_cmd': 'python -B -u -m lb_terminal',
               'use_worktree': False, 'verify_cmd': 'git --version'}
    api.post(agent + '/start', json=request).raise_for_status()
    try:
        expect(rows).to_contain_text('AGENT:agent-1', timeout=15000)
        original = page.title(), header.inner_text()
        textarea = page.locator('.xterm-helper-textarea').first
        textarea.focus()
        expect(textarea).to_be_focused()
        page.wait_for_timeout(100)
        focus = ''.join(item['data'] for item in sent if item['type'] == 'input')
        enabled = '\x1b[?1004h' in ''.join(received)
        print('custom pre-keyboard input', repr(focus), 'DECSET 1004', enabled)
        assert not focus or (enabled and focus in ('\x1b[I', '\x1b[O\x1b[I'))
        enter(page, 'title')
        expect(rows).to_contain_text('TITLE-SENT')
        assert 'LB-title-fixture' in ''.join(received)
        assert 'LB-title-fixture' not in page.locator('body').inner_text()
        assert original == (page.title(), header.inner_text())
        print('OSC title on wire, document and pane unchanged', original)
        dimensions(page, rows, sent, focus)
        capture(page, folder, 'before-verify')
        enter(page, 'end')
        expect(rows).to_contain_text('git version')
        capture(page, folder, 'after-verify')
        text = ''.join(received)
        banner = 'Running verify_cmd: git --version'
        osc = re.compile(r'\x1b\].*?(?:\x07|\x1b\\)')
        print('verify wire', repr(osc.sub('<OSC>', text[text.index(banner):])))
        plain = re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]', '', osc.sub('', text))
        assert plain.index('READY:screen') < plain.index(banner) < plain.index('git version')
        print('post-banner ED2', text.split(banner)[1].count('\x1b[2J'),
              'visible READY/banner', 'READY:screen' in rows.inner_text(), banner in rows.inner_text())
        rows.hover()
        page.mouse.wheel(0, -2000)
        page.wait_for_timeout(300)
        print('after scroll up READY visible', 'READY:screen' in rows.inner_text())
        capture(page, folder, 'scroll-up')
        offset = len(received)
        page.reload(wait_until='networkidle')
        expect(rows).to_contain_text('git version')
        snapshot = ''.join(received[offset:])
        assert 'READY:screen' in snapshot and banner in snapshot
        print('reload READY and banner on wire, visible READY/banner',
              'READY:screen' in rows.inner_text(), banner in rows.inner_text())
        capture(page, folder, 'reconnect')
    finally:
        api.post(agent + '/kill').raise_for_status()


def summary(page, api, base, folder, fixture):
    events = []

    def attach(stream):
        if urlsplit(stream.url).path == '/ws/events':
            stream.on('framereceived', lambda frame: events.append(json.loads(frame)))

    page.on('websocket', attach)
    page.reload(wait_until='networkidle')
    cmd = 'python -B -u -m lb_verify'
    data = {'title': 'Local summary', 'prompt': 'probe', 'verify_cmd': cmd}
    task = api.post(base + '/tasks', json=data).raise_for_status().json()['task_id']
    config = {'agent_ids': ['agent-1'], 'preset_id': 'custom', 'auto_fix': True,
              'custom_cmd': 'python -B -u -m lb_runner', 'task_timeout_sec': 20, 'verify_timeout_sec': 10}
    api.post(base + '/orchestrator/start', json=config).raise_for_status()
    try:
        def completed():
            row, = api.get(base + '/tasks').raise_for_status().json()
            assert row['task_id'] == task and row['status'] not in ('FAILED', 'WAITING_APPROVAL'), row['summary_result']
            return row if row['status'] == 'COMPLETED' else None

        final = until(completed, 40)
        assert final['attempt_count'] == 1 and final['base_commit'] == final['snapshot_commit']
        feedback = (fixture / 'prompt2').read_text(encoding='utf-8')
        assert (fixture / 'prompt1').read_text(encoding='utf-8').strip() == 'probe'
        assert feedback == 'probe\n\n## Verification Failure Feedback (Auto-Fix Round)\n```text\nVERIFY-RETRY\n```\n'
        log = api.get(base + f'/tasks/{task}/log').raise_for_status().json()['log']
        banner = 'Running verify_cmd: ' + cmd
        assert log.count(banner) == 2 and log.index('VERIFY-RETRY') < log.index('VERIFY-OK')
        if not page.get_by_role('button', name=re.compile('^全部 ')).is_visible():
            page.get_by_role('button', name=re.compile('任务队列')).click()
        card = page.locator('p').filter(has_text=re.compile('^VERIFY-OK$'))
        expect(card).to_be_visible()
        updates = [item['payload'] for item in events if item['type'] == 'task_updated']
        states = [item['status'] for item in updates if item['task_id'] == task]
        assert states == ['PENDING', 'RUNNING', 'VERIFYING', 'RUNNING', 'VERIFYING', 'COMPLETED'], states
        assert updates[-1]['summary_result'] == final['summary_result'] == card.inner_text() == 'VERIFY-OK'
        print('task states', states, 'REST/WS/card VERIFY-OK, round 2 feedback VERIFY-RETRY, no banners')
        capture(page, folder, 'task-summary')
        page.get_by_role('button', name='审查 Diff / 日志').click()
        page.locator('[data-inspector-tab="log"] button').first.click()
        panel = page.locator('pre').filter(has_text='VERIFY-RETRY')
        expect(panel).to_be_visible()
        assert panel.text_content().count(banner) == 2 and 'VERIFY-OK' in panel.text_content()
        print('log API and inspector retain both banners and verifier results')
        capture(page, folder, 'task-log')
    finally:
        api.post(base + '/orchestrator/stop').raise_for_status()


def inspect(folder, api, base, fixture):
    build(ROOT, str(api.base_url), folder / 'build')
    with serve(folder / 'build', 5173) as origin, sync_playwright() as engine:
        browser = engine.chromium.launch()
        print('Chromium', browser.version)
        page = browser.new_page(viewport={'width': 1440, 'height': 900})
        page.set_default_timeout(10000)
        errors = []
        page.on('pageerror', lambda error: errors.append(error.name))
        page.on('response', lambda res: errors.append(res.status) if res.status >= 400 else None)
        page.route('**/*', lambda route: route.continue_() if urlsplit(route.request.url).hostname
                   == '127.0.0.1' else route.abort())
        token = api.headers['authorization'].split()[1]
        page.add_init_script(f'if(location.origin==={json.dumps(origin)})'
                             f'window.__LOCKBAY_AUTH__={{token:{json.dumps(token)}}};')
        wire = observe_input(page)
        try:
            page.goto(origin, wait_until='networkidle')
            terminal(page, api, base, folder, wire)
            summary(page, api, base, folder, fixture)
            assert not errors, errors
        except Exception:
            page.screenshot(path=folder / 'failure.png')
            raise
        finally:
            print('page and HTTP errors', errors)
            browser.close()


def run(folder):
    if not __debug__ or folder.is_relative_to(ROOT):
        raise ValueError('assertions and a fresh external output directory required')
    folder.mkdir(parents=True)
    with tempfile.TemporaryDirectory(prefix='lb-screen-') as temp:
        fixture = Path(temp)
        repo = fixture / 'sample-repo'
        subprocess.run(['git', 'clone', '--quiet', '--depth=1', '--no-tags', ROOT.as_uri(), repo],
                       env=dict(os.environ, GIT_ALLOW_PROTOCOL='file'), check=True, timeout=60)
        for name, source in [('terminal', TERMINAL), ('runner', RUNNER), ('verify', VERIFY)]:
            (fixture / f'lb_{name}.py').write_text(source, encoding='ascii')
        with patch.dict(os.environ, PYTHONPATH=temp), daemon(repo) as (_, api, base):
            inspect(folder, api, base, fixture)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('output', type=Path)
    run(parser.parse_args().output.resolve())
