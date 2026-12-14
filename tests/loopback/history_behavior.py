"""Independent, fail-closed replay of lockbay-370e/raw1.jsonl. See HISTORY_BEHAVIOR.md."""

from argparse import ArgumentParser
from collections import Counter, defaultdict
from difflib import SequenceMatcher
from hashlib import sha256
import json
from pathlib import Path

from behavior_fields import compare_values, headers, replace_fields, substitutions
from behavior_streams import render, scheduler, terminal
from history_alignment import milestone
import history_values


PIN = 'dade49b55e96940f3d7af7431479bbdbbdd1300eac31b6c6a2e235f8598b494b'


def load(path):
    raw = path.read_bytes()
    if sha256(raw).hexdigest() != PIN:
        raise ValueError('missing, altered or different capture, review evidence before use')
    return [json.loads(line) for line in raw.splitlines()]


def strict(entries):
    history_values.observations.clear()
    for case, lane, key, row in entries:
        history_values.observations[key, case][lane].append(row)
    return history_values.compare()


def error_class(first, second):
    if first['status'] != second['status']:
        return 'status'
    bodies = [row['response']['json'] for row in (first, second)]
    if bodies[0].get('code') != bodies[1].get('code'):
        return 'code'
    if bodies[0] == bodies[1]:
        return 'same'
    fields = [[part.split(':')[0] for part in body['message'].split('; ')] for body in bodies]
    return 'detail' if fields[0] == fields[1] else 'fields'


def pair(records, links, screens, report):
    counts, issue = report
    refs = tuple(item[0] for item in records)
    key = records[0][1]
    first, second = [dict(item[2]) for item in records]
    counts['paired'] += 1
    if max(first['status'], second['status']) >= 400:
        kind = error_class(first, second)
        counts['error_' + kind] += 1
        if kind != 'same':
            issue('error_' + kind, refs)
    if key.startswith('WS /ws/terminal/'):
        terminal(refs, [row.pop('frames') for row in (first, second)], screens, issue)
    elif refs == (480, 489):
        scheduler(refs, [row.pop('frames') for row in (first, second)], links, issue)
    delta = list(compare_values(first, second, links))
    header = [path for path in delta if path.startswith(('.out.', '.in.'))]
    for path in header:
        issue(('ws' if key.startswith('WS ') else 'http') + path, refs)
    body = [path for path in delta if path not in header]
    if body:
        issue('request_or_payload', refs)
    if first['status'] == second['status']:
        counts['same_status'] += 1
    print('PAIR', *refs, key, first['status'], second['status'], 'delta', delta)


def unmatched(rows, index, lane, report, paired):
    counts, issue = report
    number, key, row = rows[index]
    counts[lane + '_unpaired'] += 1
    poll = key.startswith('GET ') and key.endswith(('/agents', '/approvals', '/tasks'))
    same = []
    for step in (1, -1):
        for pos in range(index + step, len(rows) if step > 0 else -1, step):
            if rows[pos][1:] != (key, row):
                break
            if pos in paired:
                same.append(rows[pos][0])
                break
    if poll and same:
        counts['duplicate_poll'] += 1
        print('REPEAT', lane, number, key, same)
    else:
        issue('poll_gap' if poll else 'unpaired', number)
        print('UNPAIRED', lane, number, key, row['status'])


def compare_case(case, lanes, screens, report):
    counts, issue = report
    print('CASE', case)
    left, right = lanes['python'], lanes['rust']
    links = defaultdict(lambda: ({}, {}))
    if not left or not right:
        issue('no_peer', [item[0] for item in left + right])
        for lane, rows in lanes.items():
            for number, key, row in rows:
                print('NO_PEER', lane, number, key, row['status'])
                counts[lane + '_unpaired'] += 1
        return
    ids = substitutions((left, right), case, issue)
    right = [(num, key, replace_fields(row, ids)) for num, key, row in right]
    stamps = [[milestone(key, row) for _, key, row in rows] for rows in (left, right)]
    pending = {'python': {}, 'rust': {}}
    operations = SequenceMatcher(None, *stamps, autojunk=False).get_opcodes()
    paired = {'python': set(), 'rust': set()}
    for op, start, end, other, stop in operations:
        if op == 'equal':
            paired['python'].update(range(start, end))
            paired['rust'].update(range(other, stop))
    for op, start, end, other, stop in operations:
        if op == 'equal':
            for records in zip(left[start:end], right[other:stop], strict=True):
                pair(records, links, screens, report)
        else:
            for lane, rows, indices in [('python', left, range(start, end)), ('rust', right, range(other, stop))]:
                for index in indices:
                    number, key, row = rows[index]
                    if key == 'POST /api/policy/check':
                        pending[lane][number] = rows[index]
                    else:
                        unmatched(rows, index, lane, report, paired[lane])
    for first, second in [(341, 361), (345, 365)]:
        if first in pending['python'] and second in pending['rust']:
            issue('approval_reply_order', (first, second))
            pair((pending['python'].pop(first), pending['rust'].pop(second)), links, screens, report)
    for lane, leftovers in pending.items():
        for number in leftovers:
            issue('unpaired', number)
            counts[lane + '_unpaired'] += 1
    for kind, (forward, reverse) in sorted(links.items()):
        print('LINKS', kind, len(forward), len(reverse))


def audit(entries, screens):
    issues = defaultdict(list)
    counts = Counter()
    cases = defaultdict(lambda: defaultdict(list))
    observed = defaultdict(Counter)

    def issue(kind, refs):
        issues[kind].append(refs)

    for number, (case, lane, key, row) in enumerate(entries, 1):
        counts[lane] += 1
        for field in ('server', 'vary', 'access-control-allow-origin', 'access-control-allow-credentials',
                      'sec-websocket-extensions', 'connection', 'cache-control'):
            observed['ws' if key.startswith('WS ') else 'http', lane, field][tuple(row['out'].get(field, []))] += 1
        checked = headers(row, number, issue)
        cases[case][lane].append((number, key, checked))
    for field, variants in sorted(observed.items()):
        print('HEADER', *field, dict(variants))
    if not cases:
        issue('missing_capture', 0)
    for case, lanes in cases.items():
        compare_case(case, lanes, screens, (counts, issue))
    for lane in ('python', 'rust'):
        if counts[lane] != counts['paired'] + counts[lane + '_unpaired']:
            issue('accounting', lane)
    for kind, locations in sorted(issues.items()):
        print('BLOCK', kind, len(locations), locations[:20])
    print('BEHAVIOR', 'FAIL' if issues else 'PASS', 'cases', len(cases), dict(counts))
    return issues


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('capture', type=Path)
    parser.add_argument('--strict', action='store_true')
    args = parser.parse_args()
    entries = load(args.capture)
    print('SOURCE', PIN, len(entries))
    if args.strict:
        return int(not strict(entries))
    return int(bool(audit(entries, render(entries))))


if __name__ == '__main__':
    raise SystemExit(main())
