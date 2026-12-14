"""Replay recorded outputs only. Never send input to a terminal or execute fixture text."""

from collections import defaultdict
import json
from pathlib import Path
import subprocess

from behavior_fields import compare_values


def render(entries):
    records = {}
    for number, (_, _, key, row) in enumerate(entries, 1):
        if key.startswith('WS /ws/terminal/'):
            cols, rows = {574: (95, 32), 587: (95, 32), 577: (83, 27), 590: (83, 27)}.get(number, (120, 24))
            records[number] = dict(frames=row['frames'], cols=cols, rows=rows)
    script = Path(__file__).with_name('history_screen.cjs')
    result = subprocess.run(['node', script], input=json.dumps(list(records.values())),
                            capture_output=True, encoding='utf-8', check=True, timeout=60)
    return dict(zip(records, json.loads(result.stdout), strict=True))


def visible(screens):
    return ['\n'.join(line.rstrip() for line in screen['rows']) for screen in screens]


def marker_checks(number, screens):
    text = visible(screens)
    if number in (570, 583):
        return ['close_code_1003_not_recorded']
    if number in (195, 265):
        return [name for name, found in [('agent', 'AGENT:agent-1' in text[0]),
                                         ('verify', 'git version' in text[-1])] if not found]
    if number in (306, 320):
        return [name for name, found in [('shell_output', any('\nLOCKBAY_SHELL_READY\n' in item for item in text)),
                                         ('denial', '[Policy DENIED]' in text[-1])] if not found]
    if number in (574, 587, 577, 590):
        return [word for word in ('READY:True:True:95x32', 'AGENT:agent-1', 'UNICODE:波形',
                                  'DIM:83x27', 'GOT:hello') if word not in text[-1]]
    if number in (606, 608, 609, 610, 615, 617, 618, 619):
        first = number in (606, 609, 615, 618)
        want, avoid = ('first', 'second') if first else ('second', 'first')
        if f'GOT:{want}-marker' in text[-1] and all(avoid + '-marker' not in item for item in text):
            return []
        return ['workspace_marker']
    return ['no_paired_oracle']


def terminal(refs, frames, screens, issue):
    first, second = frames
    sent = [[frame for frame in stream if frame[0] == 'send'] for stream in frames]
    received = [''.join(frame[2] for frame in stream if frame[0] == 'recv') for stream in frames]
    views = [screens[number] for number in refs]
    missing = [marker_checks(number, screens[number]) for number in refs]
    changed = [field for field in views[0][-1] if views[0][-1][field] != views[1][-1][field]]
    print('PTY', *refs, 'frames', len(first), len(second), 'raw', first == second,
          'recv_bytes', *[len(text.encode()) for text in received], received[0] == received[1],
          'send', sent[0] == sent[1], 'text_checkpoints', visible(views[0]) == visible(views[1]),
          'final_delta', changed, 'missing', missing)
    for number, view in zip(refs, views):
        final = visible(view)[-1]
        marks = ('READY:', 'AGENT:agent-1', 'git version', 'DIM:95x32', 'DIM:83x27', 'GOT:hello',
                 'GOT:first-marker', 'GOT:second-marker', 'LOCKBAY_SHELL_READY', '[Policy DENIED]')
        print('SCREEN', number, 'checkpoints', len(view), 'final_markers',
              {mark: final.count(mark) for mark in marks if mark in final})
    if sent[0] != sent[1]:
        issue('pty_inputs', refs)
    if any(missing):
        issue('pty_missing', refs)
    if views[0] != views[1]:
        issue('pty_screen', refs)
    if received[0] != received[1]:
        issue('pty_control_or_text', refs)


def schedule(frames):
    groups = defaultdict(list)
    order = []
    completed = {}
    task_ids = {}
    problems = []
    for index, frame in enumerate(frames, 1):
        direction, kind, envelope = frame
        data = envelope['json']['payload']
        entity = data.get('title') or data.get('agent_id')
        status = data['status']
        if direction != 'recv' or kind != envelope['json']['type']:
            problems.append(('envelope', index))
        order.append((entity, status))
        groups[entity].append(frame)
        if 'task_id' not in data:
            continue
        if task_ids.setdefault(entity, data['task_id']) != data['task_id']:
            problems.append(('identity', index))
        if status == 'COMPLETED':
            completed[data['task_id']] = data['snapshot_commit']
            if not data['snapshot_commit'] or data['attempt_count'] != 1:
                problems.append(('snapshot', index))
        if entity == 'child' and status != 'PENDING':
            deps = data['depends_on']
            if (deps != [task_ids.get('parent')] or not completed.get(deps[0]) or
                    completed[deps[0]] != data['base_commit']):
                problems.append(('dependency', index))
    if len(set(task_ids.values())) != 3:
        problems.append(('identity_count', len(task_ids)))
    for name in ('parent', 'child', 'independent'):
        expected = ['PENDING', 'RUNNING', 'COMPLETED']
        if name == 'parent':
            expected[2:2] = ['VERIFYING', 'RUNNING', 'VERIFYING']
        if [state for entity, state in order if entity == name] != expected:
            problems.append(('transitions', name))
    return groups, order, problems


def scheduler(refs, frames, links, issue):
    left, right = map(schedule, frames)
    for number, (_, order, problems) in zip(refs, (left, right)):
        print('SCHEDULE', number, order, problems)
        if problems:
            issue('dag', number)
    if left[1] != right[1]:
        issue('global_order', refs)
    for name in sorted(left[0].keys() | right[0].keys()):
        first, second = left[0][name], right[0][name]
        delta = list(compare_values(first, second, links))
        print('ENTITY', name, len(first), len(second), delta)
        if delta:
            issue('entity_' + name, refs)
