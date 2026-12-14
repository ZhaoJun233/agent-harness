"""Run with python -B -m unittest discover -s tests/loopback -p test_history_behavior.py -v."""

from collections import defaultdict
from contextlib import redirect_stdout
from copy import deepcopy
from io import StringIO
from pathlib import Path
import unittest

from behavior_fields import compare_values, replace_fields, wire_length
from behavior_streams import marker_checks, render, schedule, terminal
from history_behavior import audit, load


def response(data, status=200):
    body = {'json': data}
    return {'status': status, 'path': '/api/tasks', 'query': [], 'request': {'raw': {'$bytes': ''}},
            'response': body, 'in': {'host': ['127.0.0.1:9012']},
            'out': {'date': ['Sat, 12 Dec 2026 13:59:00 GMT'], 'content-type': ['application/json'],
                    'content-length': [str(wire_length(body))]}}


def replay(left, right):
    entries = [('case', lane, 'GET /api/tasks', row)
               for lane, rows in [('python', left), ('rust', right)] for row in rows]
    with redirect_stdout(StringIO()):
        return audit(entries, {})


def task_event(name, status):
    payload = dict(title=name, task_id=name, status=status, snapshot_commit=name + '-commit',
                   attempt_count=1, depends_on=['parent'] if name == 'child' else [],
                   base_commit='parent-commit' if name == 'child' else 'root')
    return ['recv', 'task_updated', {'json': {'type': 'task_updated', 'payload': payload}}]


def schedule_fixture():
    frames = []
    for name in ('parent', 'independent', 'child'):
        states = ['PENDING', 'RUNNING', 'COMPLETED']
        if name == 'parent':
            states[2:2] = ['VERIFYING', 'RUNNING', 'VERIFYING']
        frames.extend(task_event(name, status) for status in states)
    return frames


class CaptureTest(unittest.TestCase):
    def test_missing_or_different_evidence(self):
        self.assertIn('missing_capture', replay([], []))
        self.assertIn('no_peer', replay([], [response([])]))
        with self.assertRaises(ValueError):
            load(Path(__file__))

    def test_exact_repeats_only(self):
        ready = response([{'status': 'READY'}])
        pending = response([{'status': 'PENDING'}])
        self.assertFalse(replay([ready, ready], [ready]))
        self.assertIn('poll_gap', replay([pending, pending, ready], [ready]))
        self.assertIn('poll_gap', replay([ready, pending], [pending, ready]))

    def test_no_generic_string_substitution(self):
        body = {'task_id': 'old', 'prompt': 'old', 'command': 'old', 'title': 'old'}
        self.assertEqual(replace_fields(body, {'old': 'new'}), dict(body, task_id='new'))

    def test_identity_reuse_is_not_dynamic(self):
        links = defaultdict(lambda: ({}, {}))
        for field, values in [('pid', (100, 200, 201)), ('snapshot_commit', ('a'*40, 'b'*40, 'c'*40))]:
            original, peer, replacement = values
            self.assertFalse(list(compare_values({field: original}, {field: peer}, links)))
            self.assertTrue(list(compare_values({field: original}, {field: replacement}, links)))
            self.assertTrue(list(compare_values({field: replacement}, {field: peer}, links)))

    def test_timestamp_inversion(self):
        early, late = '2026-12-12T13:58:00+00:00', '2026-12-12T13:59:00+00:00'
        good = response({'created_at': early, 'updated_at': late})
        bad = response({'created_at': late, 'updated_at': early})
        self.assertIn('request_or_payload', replay([good], [bad]))


class ProtocolTest(unittest.TestCase):
    def test_response_status_code_and_missing_field(self):
        error = {'message': 'body.title: required; body.prompt: required', 'code': 'VALIDATION_ERROR'}
        original = response(error, 400)
        self.assertFalse(replay([original], [original]))
        for kind, peer in [('status', response(error, 403)), ('code', response(dict(error, code='OTHER'), 400)),
                           ('fields', response(dict(error, message='body.title: required'), 400)),
                           ('detail', response(dict(error, message=error['message'] + '!'), 400))]:
            self.assertIn('error_' + kind, replay([original], [peer]))

    def test_visible_headers_and_incorrect_length(self):
        row = response([])
        for name in ('access-control-allow-origin', 'cache-control', 'vary', 'content-type'):
            changed = deepcopy(row)
            changed['out'][name] = ['different']
            self.assertTrue(any(name in issue for issue in replay([row], [changed])))
        changed['out']['content-length'] = ['3']
        self.assertIn('wire_length', replay([row], [changed]))

    def test_task_dependency_must_be_the_actual_parent(self):
        frames = schedule_fixture()
        self.assertFalse(schedule(frames)[2])
        for _, _, event in frames[-3:]:
            event['json']['payload'].update(depends_on=['independent'], base_commit='independent-commit')
        self.assertIn(('dependency', 11), schedule(frames)[2])

    def test_early_child_and_missing_round(self):
        frames = schedule_fixture()
        early = frames[:5] + frames[-3:] + frames[5:-3]
        self.assertIn(('dependency', 7), schedule(early)[2])
        self.assertIn(('transitions', 'parent'), schedule(frames[2:])[2])

    def test_rendered_erase_and_wrong_workspace(self):
        text = 'GOT:first-marker'
        streams = [[['recv', 'text', value]] for value in (text, text + '\r\x1b[2K', text + ' second-marker')]
        screens = render([('', '', 'WS /ws/terminal/x', {'frames': frames}) for frames in streams])
        self.assertFalse(marker_checks(606, screens[1]))
        self.assertTrue(marker_checks(606, screens[2]))
        self.assertTrue(marker_checks(606, screens[3]))
        issues = {}
        with redirect_stdout(StringIO()):
            terminal((606, 615), streams[:2], {606: screens[1], 615: screens[2]}, issues.__setitem__)
        self.assertIn('pty_screen', issues)
        self.assertIn('pty_missing', issues)
