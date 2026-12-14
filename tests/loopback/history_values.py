"""Strict fixture comparison; dynamic annotations never turn a mismatch into a pass."""

from collections import defaultdict, Counter
from pathlib import Path
import json
import os
import re


observations = defaultdict(lambda: defaultdict(list))
timeline = []
volatile = {'pid', 'parent_pid', 'port', 'created_at', 'updated_at', 'started_at', 'ended_at',
            'finished_at', 'request_id', 'session_id', 'task_id', 'workspace_id', 'active_workspace_id',
            'current_task_id', 'worktree_id', 'repo_root', 'worktree_path', 'head_commit',
            'date', 'host', 'sec-websocket-key', 'sec-websocket-accept'}


def add(lane, key, row):
    case = os.environ['PYTEST_CURRENT_TEST'].split(' (')[0]
    case = re.sub(r'(?<=[\[-])(python|rust)(?=\]|-)', 'lane', case)
    observations[key, case][lane].append(row)
    timeline.append([case, lane, key, row])


def save(output):
    path = Path(output).resolve()
    if any(path.is_relative_to(root) for root in [Path.cwd().parent, Path(__file__).resolve().parents[2]]):
        raise ValueError('private fixture capture requires an external directory')
    if any({'authorization', 'cookie', 'set-cookie'} & row[side].keys()
           for _, _, _, row in timeline for side in ('in', 'out')):
        raise ValueError('refusing credential-bearing captures')
    with path.open('x', encoding='utf-8') as stream:
        for entry in timeline:
            print(json.dumps(entry, default=lambda data: {'$bytes': data.hex()}), file=stream)


def wire_headers(headers):
    items = headers.raw_items() if hasattr(headers, 'raw_items') else headers.multi_items()
    result = defaultdict(list)
    for name, value in items:
        result[name.lower()].append(value)
    return dict(result)


def decode(data):
    try:
        return {'json': json.loads(data)}
    except (TypeError, ValueError):
        return {'raw': data}


def differences(left, right, path=''):
    if type(left) != type(right):
        yield path + ':type'
    elif isinstance(left, dict):
        for field in sorted(left.keys() | right.keys()):
            child = path + '.' + field
            if field not in left or field not in right:
                yield child + ':missing'
            else:
                yield from differences(left[field], right[field], child)
    elif isinstance(left, list):
        if len(left) != len(right):
            yield path + ':length'
        for first, second in zip(left, right):
            yield from differences(first, second, path + '[]')
    elif left != right:
        field = path.rsplit('.', 1)[-1].removesuffix('[]')
        yield path + (':dynamic-candidate' if field in volatile else ':value')


def compare():
    counts = Counter()
    variants = defaultdict(set)
    for (key, case), lanes in sorted(observations.items()):
        first, second = lanes['python'], lanes['rust']
        counts['groups'] += 1
        counts['python'] += len(first)
        counts['rust'] += len(second)
        delta = Counter(differences(first, second))
        counts['unequal'] += bool(delta)
        body = {path: n for path, n in delta.items() if not path.startswith(('[].out.', '[].in.'))}
        counts['nonheader_differences'] += bool(body)
        print('VALUES', key, case, len(first), len(second), dict(delta))
        for lane, rows in lanes.items():
            for row in rows:
                for name in ('server', 'vary', 'access-control-allow-origin',
                             'access-control-allow-credentials', 'sec-websocket-extensions'):
                    variants[lane, key.startswith('WS '), name].add(tuple(row['out'].get(name, [])))
        if key.startswith('WS '):
            for index in range(max(len(first), len(second))):
                sequences = [[frame[:2] for frame in rows[index]['frames']] if index < len(rows)
                             else None for rows in (first, second)]
                counts['streams'] += 1
                counts['same_order'] += sequences[0] == sequences[1]
                print('FRAME_ORDER', case, index, sequences[0] == sequences[1], sequences)
    for key, values in sorted(variants.items()):
        print('HEADER', key, sorted(values))
    print('STRICT', dict(counts))
    return bool(counts['groups']) and not counts['unequal']
