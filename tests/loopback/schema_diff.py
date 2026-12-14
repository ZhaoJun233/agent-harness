"""Compare all schema keywords, including nested fields, defaults and required sets."""

import argparse
import json
import subprocess
from pathlib import Path

from local_daemon import EXE, ROOT


def export(root):
    binary = root / 'target' / 'debug' / EXE
    return json.loads(subprocess.check_output([binary, '--print-schema'], timeout=20))


def fields(node, path=''):
    if isinstance(node, dict):
        yield path, 'object'
        for key, value in sorted(node.items()):
            if key == 'required' and isinstance(value, list):
                value = sorted(value)
            yield from fields(value, f'{path}/{key}')
    elif isinstance(node, list):
        yield path, 'array'
        for index, value in enumerate(node):
            yield from fields(value, f'{path}/{index}')
    else:
        yield path, json.dumps(node, sort_keys=True)


def compare(historical):
    if historical.resolve() == ROOT:
        raise ValueError('expected historical export outside current tree')
    old, new = export(historical), export(ROOT)
    added = {'ws_ticket', 'discovery', 'servers', 'jobs', 'records', 'memory_record',
             'deleted_record', 'new_record'}
    assert new.keys() - old.keys() == added, new.keys() - old.keys()
    assert not old.keys() - new.keys(), old.keys() - new.keys()
    changes = []
    for name in sorted(new):
        before = dict(fields(old[name])) if name in old else {}
        after = dict(fields(new[name]))
        for key in sorted(before.keys() | after.keys()):
            print(name, key, before.get(key, '-'), after.get(key, '-'), sep='\t')
            if name in old and before.get(key) != after.get(key):
                changes.append((name, key, before.get(key), after.get(key)))
    print('common:', len(old), 'added:', sorted(added), 'changed keywords:', len(changes))
    for item in changes:
        print('CHANGE', *item)
    expected = json.loads(json.dumps(old))
    health = expected['health']
    assert health['$defs'].pop('CompatApp') == {'type': 'string', 'enum': ['agent-harness']}
    assert health['properties']['app']['$ref'] == '#/$defs/CompatApp'
    health['$defs']['Product'] = {'type': 'string', 'enum': ['lockbay']}
    health['properties']['app']['$ref'] = '#/$defs/Product'
    if dict(fields(expected)) != dict(fields({key: new[key] for key in old})):
        raise SystemExit(1)
    print('Only the Phase 2 health.app identifier change matched.')


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('assertions required')
    parser = argparse.ArgumentParser()
    parser.add_argument('historical', type=Path)
    compare(parser.parse_args().historical)
