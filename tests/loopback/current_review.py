"""Read the actual manual review snapshot, without depending on xterm rows."""

import re

from playwright.sync_api import expect

from browser import capture
from local_daemon import until


def open_review(page, agent):
    pane = page.locator(f'[data-slot-id="{agent}"]:visible')
    pane.get_by_role('button', name='回看', exact=True).click()
    dialog = page.get_by_role('dialog', name='手动验证回看')
    expect(dialog).to_be_visible()
    return dialog


def check_review(page, api, base, folder, stage):
    response = api.get(base + '/agents/agent-1/review').raise_for_status()
    assert response.headers['cache-control'] == 'no-store'
    assert api.get(base + '/agents/agent-2/review').raise_for_status().json() is None
    record = response.json()
    assert record['truncated'] is False
    dialog = open_review(page, 'agent-1')
    panel = dialog.locator('pre')
    expect(panel).to_be_visible()
    text = panel.text_content()
    assert text == record['text'] and 'AUTO-' not in text and '\x1b' not in text
    assert list(map(int, re.findall(r'HAND-(\d{4})', text))) == list(range(1, 5201))
    assert text.index('HAND-START') < text.index('HAND-END') < text.index('Running verify_cmd:') < text.index('VERIFY-PASS')
    assert not panel.evaluate('node => node.isContentEditable')
    assert panel.evaluate('''node => {
        node.scrollTop = node.scrollHeight;
        const idx = node.textContent.indexOf('HAND-5200');
        const range = new Range();
        range.setStart(node.firstChild, idx); range.setEnd(node.firstChild, idx + 9);
        const row = range.getBoundingClientRect(), box = node.getBoundingClientRect();
        return row.height > 0 && row.top >= box.top && row.bottom <= box.bottom;
    }''')
    capture(page, folder, 'review-' + stage)
    dialog.get_by_role('button', name='关闭回看').click()
    print(stage, 'read-only review: 5200 ordered, tail in viewport, verification follows, no scheduled rows')


def check_truncation(page, api, base, folder):
    agent = base + '/agents/agent-1'
    request = dict(preset_id='custom', custom_cmd='python -B -u -m lb_scroll long',
                   verify_cmd='python -B -u -m lb_scroll verify', use_worktree=False)
    api.post(agent + '/start', json=request).raise_for_status()
    try:
        until(lambda: 'VERIFY-PASS' in api.get(agent + '/review').raise_for_status().json()['text'], 30)
        dialog = open_review(page, 'agent-1')
        expect(dialog).to_contain_text('输出已截断')
        panel = dialog.locator('pre')
        text = panel.text_content()
        assert 'OLD-HEAD' not in text and 'HAND-' not in text and 'AUTO-' not in text
        assert len(text) <= 131072 and 'NEW-TAIL' in text and 'VERIFY-PASS' in text
        panel.evaluate('node => { node.scrollTop = node.scrollHeight; }')
        capture(page, folder, 'review-truncated')
        dialog.get_by_role('button', name='关闭回看').click()
        page.reload(wait_until='networkidle')
        dialog = open_review(page, 'agent-1')
        expect(dialog).to_contain_text('输出已截断')
        assert dialog.locator('pre').text_content() == text
        dialog.get_by_role('button', name='关闭回看').click()
        print('replacement run: bounded tail and truncation warning survive reload', len(text))
    finally:
        api.post(agent + '/kill').raise_for_status()
