"""Measure rendered scrollback, replay and inspector retention across current PTY stages."""

import argparse
import hashlib
import json
import re
from pathlib import Path

from playwright.sync_api import expect

from browser import capture
from current_dependencies import sample, tasks
from current_recovery import current_page
from current_review import check_review, check_truncation
from current_screen import enter
from local_daemon import daemon, until


MODULE = '''
import os, sys, time
if sys.argv[1:] == ['long']:
    print('OLD-HEAD')
    for number in range(2000):
        print('x' * 75)
        if number % 25 == 0: time.sleep(0.005)
    print('NEW-TAIL')
elif len(sys.argv) > 1:
    print('VERIFY-PASS')
else:
    scheduled = 'LOCKBAY_TASK_ID' in os.environ
    prefix = 'AUTO' if scheduled else 'HAND'
    print(prefix + '-START')
    for number in range(1, 5201):
        print(f'{prefix}-{number:04d}')
        if number % 20 == 0: time.sleep(0.004)
    print(prefix + '-END')
    if not scheduled:
        for line in sys.stdin:
            if line.strip() == 'finish': break
'''

SCAN = '''async root => {
    const view = root.querySelector('.xterm-viewport');
    const rows = root.querySelector('.xterm-rows');
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const result = [];
    const step = Math.floor(view.clientHeight * 0.8);
    if (step <= 0) throw Error('hidden terminal');
    for (let top = 0; top <= view.scrollHeight + step; top += step) {
        view.scrollTop = top;
        await frame(); await frame(); await frame();
        result.push({top: view.scrollTop, height: view.clientHeight, limit: view.scrollHeight,
            rows: Array.from(rows.children, row => row.innerText.trim())});
        if (view.scrollTop + view.clientHeight >= view.scrollHeight - 1) return result;
    }
    throw Error('incomplete scan');
}'''


def numbers(text, prefix):
    return [int(item) for item in re.findall(prefix + r'-(\d{4})', text)]


def wire(page, folder, stage, prefix):
    text = page.evaluate('channels.terminal.at(-1).text')
    digest = hashlib.sha256(text.encode()).hexdigest()
    print(stage, 'wire chars', len(text), 'SHA256', digest)
    (folder / (stage + '.txt')).write_bytes(text.encode())
    plain = re.sub(r'\x1b\].*?(?:\x07|\x1b\\)', '', text, flags=re.S)
    plain = re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]', '', plain)
    items = numbers(plain, prefix)
    print(stage, 'numbered wire occurrences', len(items), 'distinct', len(set(items)))
    assert items == list(range(1, 5201))
    assert plain.count(prefix + '-START') == plain.count(prefix + '-END') == 1
    assert plain.index(prefix + '-START') < plain.index(prefix + '-END')
    if 'before' not in stage:
        banner = 'Running verify_cmd:'
        lane = plain.split(prefix + '-START')[1]
        assert lane.count(banner) == lane.count('VERIFY-PASS') == 1
        assert lane.index(prefix + '-END') < lane.index(banner) < lane.index('VERIFY-PASS')
        print(stage, 'ED2 after banner', text.rsplit(banner, 1)[-1].count('\x1b[2J'))
    return text


def scan(page, folder, stage, prefix):
    terminal = page.locator('[data-slot-id="agent-1"] .xterm').first
    expect(terminal).to_be_visible()
    rows = terminal.locator('.xterm-rows')
    target = prefix + '-END' if 'before' in stage else 'VERIFY-PASS'
    expect(rows).to_contain_text(target, timeout=30000)
    page.wait_for_timeout(350)
    capture(page, folder, stage + '-bottom')
    rows.hover()
    page.mouse.wheel(0, -200000)
    page.wait_for_timeout(350)
    capture(page, folder, stage + '-top')
    frames = terminal.evaluate(SCAN)
    (folder / (stage + '.json')).write_text(json.dumps(frames, indent=1), encoding='utf-8')
    assert frames[0]['top'] == 0
    for prior, current in zip(frames, frames[1:]):
        assert prior['top'] < current['top'] < prior['top'] + prior['height']
        assert (prior['height'], prior['limit']) == (current['height'], current['limit'])
    text = '\n'.join(line for window in frames for line in window['rows'])
    found = sorted(set(numbers(text, prefix)))
    print(stage, 'viewports', len(frames), 'rows', len(frames[0]['rows']), 'numbered visible',
          len(found), 'range', found[:1], found[-1:], 'START', prefix + '-START' in text,
          'END', prefix + '-END' in text, 'banner', 'Running verify_cmd:' in text, 'verify', 'VERIFY-PASS' in text)
    assert target in text and found and found == list(range(found[0], found[-1] + 1))
    return found


def manual(page, api, base, folder):
    agent = base + '/agents/agent-1'
    request = dict(preset_id='custom', custom_cmd='python -B -u -m lb_scroll', use_worktree=False,
                   verify_cmd='python -B -u -m lb_scroll verify')
    api.post(agent + '/start', json=request).raise_for_status()
    try:
        before = scan(page, folder, 'manual-before', 'HAND')
        wire(page, folder, 'manual-before', 'HAND')
        assert before[-1] == 5200 and len(before) >= 5000
        enter(page, 'finish')
        after = scan(page, folder, 'manual-after', 'HAND')
        live = wire(page, folder, 'manual-after', 'HAND')
        print('manual visible before but missing after', len(set(before) - set(after)))
        assert api.get(base + '/tasks').raise_for_status().json() == []
        check_review(page, api, base, folder, 'full')
        page.reload(wait_until='networkidle')
        replay = scan(page, folder, 'manual-reload', 'HAND')
        snapshot = wire(page, folder, 'manual-reload', 'HAND')
        print('manual replay same raw bytes', live == snapshot, 'same visible numbered set', after == replay)
        assert live == snapshot
        log = page.locator('[data-inspector-tab="log"] button').first
        if not log.is_visible():
            page.get_by_role('button', name=re.compile('切换右侧检视面板')).click()
        expect(log).to_be_visible()
        expect(log).to_be_disabled()
        print('manual task list empty, inspector log disabled')
        capture(page, folder, 'manual-disabled-log')
        page.set_viewport_size({'width': 1440, 'height': 680})
        page.reload(wait_until='networkidle')
        compact = scan(page, folder, 'manual-compact', 'HAND')
        assert live == wire(page, folder, 'manual-compact', 'HAND')
        check_review(page, api, base, folder, 'compact')
        print('manual newly visible after compact reload', sorted(set(compact) - set(replay)))
        page.set_viewport_size({'width': 1440, 'height': 900})
        page.reload(wait_until='networkidle')
    finally:
        api.post(agent + '/kill').raise_for_status()


def inspector(page, folder, clean):
    if not page.get_by_role('button', name=re.compile('^全部 ')).is_visible():
        page.get_by_role('button', name=re.compile('任务队列')).click()
    page.get_by_role('button', name='审查 Diff / 日志').click()
    page.locator('[data-inspector-tab="log"] button').first.click()
    panel = page.locator('pre').filter(has_text='AUTO-START')
    expect(panel).to_be_visible()
    assert panel.text_content() == clean
    for place, marker in [('top', 'AUTO-START'), ('bottom', 'VERIFY-PASS')]:
        visible = panel.evaluate('''async (panel, marker) => {
            const node = panel.firstChild;
            const offset = node.textContent.indexOf(marker);
            const range = document.createRange();
            range.setStart(node, offset); range.setEnd(node, offset + marker.length);
            panel.scrollTop = marker === 'AUTO-START' ? 0 : panel.scrollHeight;
            await new Promise(resolve => requestAnimationFrame(resolve));
            const box = range.getBoundingClientRect(), viewport = panel.getBoundingClientRect();
            return box.height > 0 && box.top >= viewport.top && box.bottom <= viewport.bottom;
        }''', marker)
        assert visible, marker
        capture(page, folder, 'inspector-' + place)
    print('inspector equals REST log, start and verify markers scrolled into view')


def scheduled(page, api, base, folder):
    data = dict(title='Scrollback', prompt='local', verify_cmd='python -B -u -m lb_scroll verify')
    task = api.post(base + '/tasks', json=data).raise_for_status().json()['task_id']
    config = dict(agent_ids=['agent-1'], preset_id='custom', auto_fix=False,
                  custom_cmd='python -B -u -m lb_scroll', task_timeout_sec=40, verify_timeout_sec=20)
    api.post(base + '/orchestrator/start', json=config).raise_for_status()
    try:
        until(lambda: tasks(api, base)['Scrollback']['status'] == 'COMPLETED', 60)
        final = tasks(api, base)['Scrollback']
        assert final['snapshot_commit'] == final['base_commit'] and final['summary_result'] == 'VERIFY-PASS'
        visible = scan(page, folder, 'scheduled-after', 'AUTO')
        combined = wire(page, folder, 'scheduled-after', 'AUTO')
        assert combined.index('HAND-END') < combined.index('VERIFY-PASS') < combined.index('AUTO-START')
        clean = api.get(base + f'/tasks/{task}/log').raise_for_status().json()['log']
        assert numbers(clean, 'AUTO') == list(range(1, 5201))
        assert clean.index('AUTO-START') < clean.index('AUTO-END') < clean.index('Running verify_cmd:') < clean.index('VERIFY-PASS')
        print('log 5200 ordered rows, recovered beyond terminal', 5200 - len(visible))
        inspector(page, folder, clean)
        check_review(page, api, base, folder, 'after-task')
    finally:
        api.post(base + '/orchestrator/stop').raise_for_status()


def run(folder):
    with sample() as repo:
        (repo.parent / 'lb_scroll.py').write_text(MODULE, encoding='ascii')
        with daemon(repo) as (_, api, base), current_page(folder, api) as page:
            manual(page, api, base, folder)
            scheduled(page, api, base, folder)
            check_truncation(page, api, base, folder)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('output', type=Path)
    run(parser.parse_args().output.resolve())
