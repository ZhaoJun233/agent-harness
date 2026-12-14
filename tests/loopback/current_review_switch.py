"""Exercise real review dialogs and an asynchronous worktree start failure."""

import argparse
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect

from browser import capture
from current_dependencies import slots
from current_recovery import current_page
from current_review import open_review
from local_daemon import daemon, until, workspace


def focus(page, base):
    ws = base.rsplit('/', 1)[1]
    page.locator(f'[data-workspace-node="{ws}"] button[title]').first.click()
    pane = page.locator(f'[data-workspace-id="{ws}"][data-slot-id="agent-1"]')
    expect(pane).to_be_visible()
    expect(page.locator('[data-slot-id="agent-1"]:visible')).to_have_count(1)
    return pane


def review(page, api, base, folder, label, expected):
    path = base + '/agents/agent-1/review'
    with page.expect_response(lambda res: urlsplit(res.url).path == path) as read:
        dialog = open_review(page, 'agent-1')
    response = read.value
    assert response.status == 200 and response.headers['cache-control'] == 'no-store'
    assert response.json() == api.get(path).raise_for_status().json() == expected
    if expected and expected['text']:
        expect(dialog.locator('pre')).to_be_visible()
        assert dialog.locator('pre').text_content() == expected['text']
    else:
        expect(dialog).to_contain_text('本次会话暂无手动验证输出')
        expect(dialog.locator('pre')).to_have_count(0)
    capture(page, folder, label)
    dialog.get_by_role('button', name='关闭回看').click()
    expect(dialog).to_have_count(0)


def start(api, base, label, worktree=False):
    agent = base + '/agents/agent-1'
    command = 'python -B -u -m lb_marker '
    request = dict(preset_id='custom', custom_cmd=command + label, use_worktree=worktree,
                   verify_cmd=command + 'verify')
    response = api.post(agent + '/start', json=request).raise_for_status()
    assert response.json()['status'] == 'RUNNING'

    def finished():
        slot = slots(api, base)['agent-1']
        if slot['status'] in ('FAILED', 'IDLE'):
            return slot

    slot = until(finished, 20)
    assert all(slot[field] is None for field in ('worktree_id', 'worktree_path', 'current_task_id'))
    record = api.get(agent + '/review').raise_for_status().json()
    print(label, 'start HTTP', response.status_code, 'final', slot['status'],
          'error', slot['last_error'], 'review', record)
    assert record['truncated'] is False
    if worktree:
        assert slot['status'] == 'FAILED' and slot['last_error'] and record['text'] == ''
        return slot['last_error']
    assert slot['status'] == 'IDLE' and slot['last_error'] is None
    assert record['text'].index('ROW-' + label) < record['text'].index('ROW-verify')
    return record


def exercise(page, api, first, second, folder):
    focus(page, first)
    alpha = start(api, first, 'alpha')
    review(page, api, first, folder, 'initial-alpha', alpha)
    focus(page, second)
    review(page, api, second, folder, 'second-empty', None)
    beta = start(api, second, 'beta')
    assert 'ROW-alpha' not in beta['text']
    review(page, api, second, folder, 'second-beta', beta)
    pane = focus(page, first)
    review(page, api, first, folder, 'back-alpha', alpha)
    error = start(api, first, 'unstarted', worktree=True)
    expect(pane).to_contain_text(error)
    expect(pane.get_by_role('button', name='启动', exact=True)).to_be_enabled()
    capture(page, folder, 'failed-start')
    review(page, api, first, folder, 'failed-empty', {'text': '', 'truncated': False})
    focus(page, second)
    review(page, api, second, folder, 'unaffected-beta', beta)
    pane = focus(page, first)
    expect(pane).to_contain_text(error)
    gamma = start(api, first, 'gamma')
    expect(pane).not_to_contain_text(error)
    assert all(tag not in gamma['text'] for tag in ('ROW-alpha', 'ROW-beta', 'ROW-unstarted'))
    capture(page, folder, 'restarted')
    review(page, api, first, folder, 'new-gamma', gamma)
    focus(page, second)
    review(page, api, second, folder, 'final-beta', beta)


def run(folder):
    with workspace() as repo, workspace() as other:
        second = other.with_name('second-repo')
        other.rename(second)
        for root in (repo, second):
            (root / 'lb_marker.py').write_text("import sys\nprint('ROW-' + sys.argv[1])\n", encoding='ascii')
        with daemon(repo) as (_, api, first):
            result = api.post('/api/workspaces', json={'repo_root': str(second)}).raise_for_status().json()
            base = '/api/workspaces/' + result['active_workspace_id']
            assert base != first
            with current_page(folder, api) as page:
                exercise(page, api, first, base, folder)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('output', type=Path)
    run(parser.parse_args().output.resolve())
