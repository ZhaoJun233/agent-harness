"""Read only the disputed historical observations. No equivalence verdict or new capture."""

import argparse
import re
from pathlib import Path

from history_behavior import load


def body(rows, number):
    return rows[number - 1][3]['response']['json']


def approvals(rows):
    for pending, decision, check, allowed in [(339, 340, 341, False), (343, 344, 345, True),
                                              (360, 362, 361, False), (364, 366, 365, True)]:
        request, = body(rows, pending)
        assert request['approved'] is None and request['action_type'] == 'git_config_override'
        reply = rows[decision - 1][3]
        assert reply['path'].endswith('/approvals/' + request['request_id'])
        assert reply['request']['json']['approved'] is allowed
        assert body(rows, decision) == dict(request, approved=allowed)
        assert rows[check - 1][3]['request']['json']['command'] == request['command']
        assert body(rows, check)['allowed'] is allowed
        print('hook pending/decision/check', pending, decision, check, 'allowed', allowed,
              'completion_order', 'decision-first' if decision < check else 'check-first')
    for first, empty, late in [(347, 351, 352), (367, 368, 369)]:
        request, = body(rows, first)
        assert request['approved'] is None and request['action_type'] == 'git_config_override'
        assert all(body(rows, number) == [request] for number in range(first, empty))
        assert body(rows, empty) == []
        reply = rows[late - 1][3]
        assert reply['status'] == 404 and reply['path'].endswith('/' + request['request_id'])
        assert body(rows, late)['code'] == 'NOT_FOUND'
        print('disconnect pending/drained/late', list(range(first, empty)), empty, late)
    assert body(rows, 346) == [] and rows[345][3]['path'] == rows[346][3]['path']
    assert rows[345][0] == rows[366][0] and rows[345][2] == rows[366][2]
    print('346 extra pre-pending poll, no Rust peer; 351/368 are post-disconnect')


def partial_edit(rows):
    case = 'tests/test_lockbay_terminal.py::test_guarded_shell_echoes_partial_edit_without_submitting'
    observations = [(number, lane) for number, (name, lane, _, _) in enumerate(rows, 1) if name == case]
    assert observations == [(number, 'rust') for number in range(594, 604)]
    assert rows[593][3]['request']['json'] == {'use_worktree': False}
    assert body(rows, 594)['status'] == 'RUNNING'
    for number in [595, 596, 597]:
        slot, = [item for item in body(rows, number)['agents'] if item['agent_id'] == 'agent-1']
        assert slot['status'] == 'RUNNING' and bool(slot['pid']) == (number == 597)
    frames = rows[597][3]['frames']
    assert [frame[2]['json']['data'] for frame in frames if frame[0] == 'send'] == [
        'echo preview-unique', '\x15cd .\r', 'echo context-check\r']
    assert 'echo preview-unique' in ''.join(frame[2] for frame in frames if frame[0] == 'recv')
    assert body(rows, 599) == []
    before, = body(rows, 600)
    after, = body(rows, 602)
    assert before['command'] == 'cd .' and after['command'] == 'echo context-check'
    assert before['action_type'] == after['action_type'] == 'shell_context'
    assert before['request_id'] != after['request_id'] and after['approved'] is None
    assert rows[600][3]['path'].endswith('/' + before['request_id'])
    assert body(rows, 601) == dict(before, approved=True) and body(rows, 603)['killed'] is True
    print('594 start, 595-597 pid, 598 WS, 599 empty, 600-602 scoped approvals, 603 kill')
    print('Rust-only 10, Python 0, no peer; WS grouped by first frame, not a global timeline')


def resizing(rows):
    for live, replay, sends, tokens in [(574, 577, 1, ['83x27']),
                                        (587, 590, 3, ['95x32', '95x32', '83x27', '83x27'])]:
        frames = rows[live - 1][3]['frames']
        commands = [item['json'].get('data') for side, kind, item in frames
                    if side == 'send' and kind == 'input']
        assert commands.count('size\r') == sends
        for number in (live, replay):
            text = ''.join(part for side, _, part in rows[number - 1][3]['frames'] if side == 'recv')
            assert re.findall(r'DIM:(\d+x\d+)', text) == tokens and 'GOT:hello' in text
        print('live/reconnect', live, replay, 'size commands', sends, 'DIM wire occurrences', tokens)
    redraw = rows[586][3]['frames'][7]
    assert redraw[:2] == ['recv', 'text'] and '\x1b[8;27;83t' in redraw[2]
    assert 'READY:' in redraw[2] and 'DIM:95x32' in redraw[2]
    print('587 frame 8 redraws READY and prior DIM; no independent historical process trace')


def inspect(path):
    rows = load(path)
    for number in (570, 583):
        record = rows[number - 1][3]
        assert record['frames'] == [['send', 'resize', {'json': {'type': 'resize', 'cols': 95, 'rows': 32}}],
                                    ['send', 'binary', {'$bytes': b'binary'.hex()}]]
        assert 'close_code' not in record
    print('570/583 missing wire close codes; historical test assertion is separate evidence')
    approvals(rows)
    partial_edit(rows)
    resizing(rows)


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('assertions required')
    parser = argparse.ArgumentParser()
    parser.add_argument('raw', type=Path)
    inspect(parser.parse_args().raw)
