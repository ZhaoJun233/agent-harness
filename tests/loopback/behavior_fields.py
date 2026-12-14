"""Evidence-scoped substitutions for the pinned pair of historical loopback runs."""

from base64 import b64decode, b64encode
from collections import defaultdict
from datetime import datetime
from email.utils import parsedate_to_datetime
from hashlib import sha1
import json
import re
from urllib.parse import parse_qs, urlsplit

from history_alignment import anchors, objects


def wire_length(body):
    if 'json' in body:
        return len(json.dumps(body['json'], separators=(',', ':'), ensure_ascii=False).encode())
    return len(bytes.fromhex(body['raw']['$bytes']))


def handshake(row):
    key, = row['in']['sec-websocket-key']
    digest = sha1((key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').encode()).digest()
    return (len(b64decode(key, validate=True)) == 16 and
            row['out']['sec-websocket-accept'] == [b64encode(digest).decode()])


def headers(row, at, issue):
    row = {**row, 'in': dict(row['in']), 'out': dict(row['out'])}
    for side, body in [('in', 'request'), ('out', 'response')]:
        values = row[side]
        if 'content-length' in values:
            if values['content-length'] != [str(wire_length(row[body]))]:
                issue('wire_length', at)
            values['content-length'] = ['checked']
    date, = row['out']['date']
    if not 1797083820 <= parsedate_to_datetime(date).timestamp() < 1797084060:
        issue('date', at)
    row['out']['date'] = ['capture-window']
    if 'frames' in row:
        if not handshake(row):
            issue('handshake', at)
        row['in']['sec-websocket-key'] = ['checked']
        row['out']['sec-websocket-accept'] = ['checked']
        row['out']['connection'] = [value.lower() for value in row['out']['connection']]
    return row


def tokens(session):
    query = parse_qs(urlsplit(session['proxy_url']).query)
    auth, = query['__harness_preview_token']
    return auth, session['session_token']


def bindings(rows, case):
    found = defaultdict(dict)
    for anchor, data in anchors(rows).items():
        if anchor == ('workspace', 'initial') and len(data) > 1:
            named = {obj['workspace_id'] for _, _, row in rows for obj in objects(row)
                     if 'workspace_id' in obj and 'repo_root' in obj}
            if data.keys() <= named:
                continue
        found[anchor] = data
    for number, key, row in rows:
        host, = row['in']['host']
        if re.fullmatch(r'127\.0\.0\.1:\d+', host) and 0 < int(host.split(':')[1]) <= 65535:
            found['daemon', 'host'].setdefault(host, number)
        for obj in objects(row):
            if 'session_id' in obj and 'proxy_origin' in obj:
                for field, value in zip(('preview_query', 'preview_session'), tokens(obj)):
                    if re.fullmatch(r'[\w-]{43}|[0-9a-f]{64}', value):
                        found[field, 'issued'].setdefault(value, number)
                origin = obj['proxy_origin']
                if re.fullmatch(r'http://127\.0\.0\.1:\d+', origin):
                    found['proxy', 'origin'].setdefault(origin, number)
            if key.endswith('/preview/sessions') and 'target_url' in obj:
                origin = re.match(r'http://127\.0\.0\.1:\d+(?=/)', obj['target_url'])
                if origin:
                    found['target', 'origin'].setdefault(origin[0], number)
            if 'note_id' in obj and re.fullmatch('dn-[0-9a-f]{12}', obj['note_id']):
                found['note', 'created'].setdefault(obj['note_id'], number)
                capture = re.search(r'cap-[0-9a-f]{12}', obj.get('screenshot_rel_path') or '')
                if capture:
                    found['capture', 'created'].setdefault(capture[0], number)
        prefix = case.split('::')[-1][:30]
        for match in re.finditer(r'pytest-308/(' + re.escape(prefix) + r'[01])/',
                                 json.dumps(row).replace('\\\\', '/')):
            found['tmp', 'pytest'].setdefault(match[1], number)
    return found


FORMATS = {'task': '[0-9a-f]{12}', 'approval': '[0-9a-f]{12}', 'preview': 'prv-[0-9a-f]{12}',
           'workspace': 'ws-[0-9a-f]{12}'}


def substitutions(lanes, case, issue):
    left, right = [bindings(rows, case) for rows in lanes]
    forward, reverse = {}, {}
    for anchor in sorted(left.keys() | right.keys(), key=repr):
        kind = anchor[0]
        first, second = left[anchor], right[anchor]
        if len(first) != 1 or len(second) != 1:
            issue('ambiguous_' + kind, [list(first.values()), list(second.values())])
            continue
        source, target = next(iter(first)), next(iter(second))
        refs = first[source], second[target]
        if kind in FORMATS and not all(re.fullmatch(FORMATS[kind], item) for item in (source, target)):
            issue('format_' + kind, refs)
            continue
        if forward.get(source, target) != target or reverse.get(target, source) != source:
            issue('collision_' + kind, refs)
            continue
        if source in forward:
            continue
        if kind in {'preview_query', 'preview_session'} and len(source) != len(target):
            issue(kind + '_length', refs)
        print('BIND', kind, *refs, 'rank' if isinstance(anchor[-1], int) else 'unique')
        forward[source], reverse[target] = target, source
    return {key: val for key, val in reverse.items() if key != val}


def replace_fields(data, ids, field=''):
    if isinstance(data, list):
        return [replace_fields(value, ids, field) for value in data]
    if isinstance(data, dict):
        return {name: replace_fields(value, ids, name) for name, value in data.items()}
    if isinstance(data, str) and field in {
        'host', 'path', 'workspace_id', 'active_workspace_id', 'session_id', 'request_id',
        'task_id', 'depends_on', 'current_task_id', 'worktree_id', 'worktree_path', 'message',
        'note_id', 'rel_path', 'screenshot_rel_path', 'terminal_prompt', 'task_prompt',
        'proxy_url', 'proxy_origin', 'session_token', 'console_errors', 'page_url',
        'repo_root', 'recent_workspaces', 'target_url', 'cwd',
    } and ids:
        pattern = r'(?<![\w-])(?:' + '|'.join(map(re.escape, ids)) + r')(?![\w-])'
        return re.sub(pattern, lambda match: ids[match[0]], data)
    return data


def dynamic_kind(field, value):
    if field in {'created_at', 'updated_at'} and isinstance(value, str):
        stamp = datetime.fromisoformat(value)
        if stamp.tzinfo and 1797083820 <= stamp.timestamp() < 1797084060:
            return field
    if field == 'mtime_ns' and type(value) is int and 1797083820 <= value / 1e9 < 1797084060:
        return field
    if field == 'pid' and type(value) is int and 0 < value <= 2**32 - 1:
        return field
    if field == 'instance' and isinstance(value, str) and re.fullmatch('[0-9a-f]{32}', value):
        return field
    if field in {'base_commit', 'head_commit', 'merge_commit', 'snapshot_commit'} and isinstance(value, str):
        if re.fullmatch('[0-9a-f]{40}', value):
            return 'commit'
    return None


def compare_values(first, second, links, path=''):
    if type(first) != type(second):
        yield path + ':type'
    elif isinstance(first, dict):
        for obj in (first, second):
            if obj.get('updated_at') and obj.get('created_at'):
                if datetime.fromisoformat(obj['updated_at']) < datetime.fromisoformat(obj['created_at']):
                    yield path + ':time_order'
        for key in sorted(first.keys() | second.keys()):
            child = path + '.' + key
            if key not in first or key not in second:
                yield child + ':missing'
            else:
                yield from compare_values(first[key], second[key], links, child)
    elif isinstance(first, list):
        if len(first) != len(second):
            yield path + ':length'
        for index, pair in enumerate(zip(first, second)):
            yield from compare_values(*pair, links, f'{path}[{index}]')
    else:
        field = path.split('.')[-1]
        kind = dynamic_kind(field, first)
        if kind and kind == dynamic_kind(field, second):
            forward, reverse = links[kind]
            if forward.setdefault(first, second) != second or reverse.setdefault(second, first) != first:
                yield path + ':collision'
        elif first != second:
            yield path + ':value'
