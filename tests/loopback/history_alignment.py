"""Offline diagnostics only. Never replaces history_matrix or changes its verdict."""

from collections import Counter, defaultdict
from difflib import SequenceMatcher
from hashlib import sha256
import json
from pathlib import Path
import re
import sys

from history_values import differences


def objects(data):
    if isinstance(data, dict):
        yield data
        for value in data.values():
            yield from objects(value)
    elif isinstance(data, list):
        for value in data:
            yield from objects(value)


def anchors(rows):
    found = defaultdict(dict)
    decisions = defaultdict(list)
    for _, key, row in rows:
        if key.startswith('POST ') and '/approvals/' in key:
            decisions[row['path'].split('/')[-1]].append(json.dumps(row['request'], sort_keys=True))
    for number, key, row in rows:
        match = re.search(r'/(?:workspaces|terminal)/(ws-[a-f0-9]+)(?:/|$)', row['path'])
        if match:
            found['workspace', 'initial'].setdefault(match[1], number)
        for obj in objects(row):
            if obj.get('workspace_id') and obj.get('repo_root'):
                name = re.split(r'[/\\]', obj['repo_root'])[-1]
                found['workspace', name].setdefault(obj['workspace_id'], number)
            if obj.get('task_id') and 'title' in obj:
                found['task', obj['title'], obj.get('prompt')].setdefault(obj['task_id'], number)
            if obj.get('request_id') and 'command' in obj:
                anchor = ('approval', obj.get('agent_id'), obj.get('action_type'), obj['command'],
                          tuple(decisions[obj['request_id']]))
                found[anchor].setdefault(obj['request_id'], number)
            if obj.get('session_id') and 'proxy_origin' in obj:
                found['preview', 'origin'].setdefault(obj['session_id'], number)
    for anchor in list(found):
        if anchor[0] == 'approval' and len(found[anchor]) > 1:
            for rank, (identifier, number) in enumerate(found.pop(anchor).items()):
                found[anchor + (rank,)][identifier] = number
    return found


def mapping(left, right):
    lanes = anchors(left), anchors(right)
    forward, reverse = {}, {}
    for anchor in sorted(set(lanes[0]) | set(lanes[1]), key=repr):
        first, second = [lane[anchor] for lane in lanes]
        if len(first) != 1 or len(second) != 1:
            print('UNRESOLVED', anchor[0], list(first.values()), list(second.values()))
            continue
        source, target = next(iter(first)), next(iter(second))
        if forward.get(source, target) != target or reverse.get(target, source) != source:
            print('CONFLICT', anchor[0], first[source], second[target])
            continue
        if source not in forward:
            print('MAP', anchor[0], first[source], second[target], source, target)
        forward[source], reverse[target] = target, source
    assert len(forward) == len(reverse)
    return reverse


def mapped(data, ids):
    if isinstance(data, list):
        return [mapped(value, ids) for value in data]
    if isinstance(data, dict):
        return {key: mapped(value, ids) for key, value in data.items()}
    if isinstance(data, str) and ids:
        pattern = r'(?<![\w-])(?:' + '|'.join(map(re.escape, ids)) + r')(?![\w-])'
        return re.sub(pattern, lambda match: ids[match[0]], data)
    return data


def milestone(key, row):
    state = []
    if key.startswith('GET ') and key.endswith(('/agents', '/approvals', '/tasks')):
        for obj in objects(row['response']):
            if 'status' in obj or 'approved' in obj:
                state.append(tuple(obj.get(field) for field in (
                    'agent_id', 'task_id', 'current_task_id', 'request_id', 'status', 'approved')))
    return key, row['path'], tuple(state)


def terminal(first, second):
    merged = []
    for frames in (first, second):
        output = b''.join(data.encode() if isinstance(data, str) else bytes.fromhex(data['$bytes'])
                          for direction, _, data in frames if direction == 'recv')
        merged.append(output)
    offset = next((pos for pos, pair in enumerate(zip(*merged)) if pair[0] != pair[1]),
                  min(map(len, merged)))
    print('PTY', 'frames', len(first), len(second), 'raw_equal', first == second,
          'types_equal', [item[:2] for item in first] == [item[:2] for item in second],
          'send_equal', [item for item in first if item[0] == 'send'] ==
          [item for item in second if item[0] == 'send'], 'recv_equal', merged[0] == merged[1],
          'first_diff', None if merged[0] == merged[1] else offset,
          [(len(data), sha256(data).hexdigest()) for data in merged])


def scheduler(frames):
    ordered, entities = [], defaultdict(list)
    for index, (_, kind, frame) in enumerate(frames, 1):
        data = frame['json']['payload']
        entity = data.get('title') or data.get('agent_id')
        ordered.append((kind, entity, data.get('status')))
        entities[entity].append(data.get('status'))
        print('EVENT', index, entity, data.get('status'), data.get('assigned_agent_id'), data.get('pid'))
    return ordered, entities


def diagnose(left, right, counts):
    ids = mapping(left, right)
    normalized = [(number, key, mapped(row, ids)) for number, key, row in right]
    lanes = left, normalized
    stamps = [[milestone(key, row) for _, key, row in rows] for rows in lanes]
    common = Counter(stamps[0]) & Counter(stamps[1])
    aligned = SequenceMatcher(None, *stamps, autojunk=False)
    for action, start, end, other, stop in aligned.get_opcodes():
        if action != 'equal':
            for lane, rows in [('python', left[start:end]), ('rust', normalized[other:stop])]:
                for number, key, row in rows:
                    counts[lane + '_unpaired'] += 1
                    print('UNPAIRED', lane, number, key, row['status'], milestone(key, row)[2])
            continue
        for pair, peer in zip(left[start:end], normalized[other:stop], strict=True):
            number, key, first = pair
            index, _, second = peer
            counts['paired'] += 1
            common[milestone(key, first)] -= 1
            delta = Counter(differences(first, second))
            print('PAIR', number, index, key, dict(delta))
            if first['status'] >= 400 or second['status'] >= 400:
                counts['errors'] += 1
                same = first['response'] == second['response'] and first['status'] == second['status']
                counts['error_equal'] += same
                if not same:
                    print('ERROR_DELTA', number, index, first['status'], second['status'],
                          first['response'], second['response'])
            if key.startswith('WS /ws/terminal'):
                terminal(first['frames'], second['frames'])
            if key == 'WS /ws/events' and any(frame[1] == 'agent_status' for frame in first['frames']):
                events = [scheduler(row['frames']) for row in (first, second)]
                print('ORDER_EQUAL', events[0][0] == events[1][0], 'BY_ENTITY',
                      {name: events[0][1][name] == events[1][1][name]
                       for name in sorted(events[0][1].keys() | events[1][1].keys(), key=str)})
    for stamp, amount in common.items():
        if amount:
            print('ORDER_OR_ALIGNMENT_GAP', stamp, amount)


def analyze(path):
    cases = defaultdict(lambda: defaultdict(list))
    counts = Counter()
    headers = defaultdict(set)
    with path.open(encoding='utf-8') as source:
        for number, line in enumerate(source, 1):
            case, lane, key, row = json.loads(line)
            cases[case][lane].append((number, key, row))
            counts[lane] += 1
            for field in ('server', 'vary', 'access-control-allow-origin',
                          'access-control-allow-credentials', 'sec-websocket-extensions'):
                headers[key.startswith('WS '), field, lane].add(tuple(row['out'].get(field, [])))
    for case, lanes in cases.items():
        print('CASE', case)
        diagnose(lanes['python'], lanes['rust'], counts)
    for key, values in sorted(headers.items()):
        print('HEADER', key, sorted(values))
    for lane in ('python', 'rust'):
        assert counts[lane] == counts['paired'] + counts[lane + '_unpaired']
    print('DIAGNOSTIC_ONLY', dict(counts))


if __name__ == '__main__':
    analyze(Path(sys.argv[1]))
