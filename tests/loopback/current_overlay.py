"""Guarded shell overlays against the current daemon, rendered by the repository's xterm."""

import json
import subprocess
import time
import unittest
from contextlib import contextmanager
from pathlib import Path

from current_transport import channel, daemon, until, workspace


@contextmanager
def shell():
    with workspace() as repo, daemon(repo) as (_, api, base), channel(api, base) as term:
        agent = base + '/agents/agent-1'
        api.post(agent + '/start', json={'use_worktree': False}).raise_for_status()
        trace = []

        def read(data='', marker=''):
            if data:
                term.send(json.dumps(dict(type='input', data=data)))
            start = time.monotonic()
            result = ''
            while time.monotonic() - start < 10:
                try:
                    result += term.recv(timeout=0.25)
                except TimeoutError:
                    if marker in result:
                        break
            assert marker in result, (marker, repr(result[:100]))
            trace.append(result)
            return ''.join(trace)

        def replay():
            with channel(api, base) as stream:
                return stream.recv(timeout=5)

        try:
            read(marker='>')
            yield repo, api, base, term, read, replay
        finally:
            api.post(agent + '/kill').raise_for_status()


def render(cols, rows, *texts):
    specs = [dict(cols=cols, rows=rows, frames=[['recv', 'text', text]]) for text in texts]
    out = subprocess.run(['node', Path(__file__).with_name('history_screen.cjs')],
                         input=json.dumps(specs), encoding='utf-8', capture_output=True, check=True, timeout=20)
    return [stage[-1] for stage in json.loads(out.stdout)]


def deny(api, base, expected):
    path = base + '/approvals'
    item, = until(lambda: api.get(path).raise_for_status().json())
    assert item['command'] == expected
    decision = api.post(path + '/' + item['request_id'], json={'approved': False}).raise_for_status().json()
    assert decision == dict(item, approved=False) and not api.get(path).json()


class Edges(unittest.TestCase):
    def test_nested(self):
        with shell() as (repo, api, base, _, read, replay):
            (repo / 'nested.py').write_text(r'''
import sys
print('\x1b[?1049h\x1b[HNESTED',flush=True)
for line in sys.stdin:
    with open('received', 'a') as f: f.write(line)
    if line.strip() == 'echo done': break
print('\x1b[?1049lMAIN_SCREEN',flush=True)
''', encoding='ascii')
            child = read('python -u nested.py\r', 'NESTED')
            assert '\x1b[?1049h' in child
            command = 'git -c color.ui=false status'
            waiting = read(command + '\recho NEVER\r')
            deny(api, base, command)
            resumed = read('draft\x15')
            print('nested pause/deny extra bytes', len(resumed)-len(child))
            assert child == waiting == resumed == replay()
            review = api.get(base + '/agents/agent-1/review').raise_for_status().json()['text']
            assert review.index('[Policy PAUSED]') < review.index('[Policy DENIED]') and 'NEVER' not in review
            main = read('echo done\r', 'MAIN_SCREEN')
            assert (repo / 'received').read_text().splitlines() == ['echo done']
            assert main.count('\x1b[?1049l') == 1
            a, b, c = render(120, 24, child, main, replay())
            assert 'NESTED' in a['rows'][0] and b == c and 'MAIN_SCREEN' in ''.join(b['rows'])

    def test_narrow(self):
        with shell() as (_, api, base, term, read, replay):
            for cols, rows in [(8, 2), (2, 1), (1, 1)]:
                with self.subTest(size=(cols, rows)):
                    term.send(json.dumps(dict(type='resize', cols=cols, rows=rows)))
                    time.sleep(.25)
                    initial = read()
                    command = 'git -c color.ui=false status'
                    waiting = read(command + '\r')
                    deny(api, base, command)
                    denied = read()
                    restored = read('\x15')
                    start, pause, end, clear, reload = render(cols, rows, initial, waiting, denied, restored, replay())
                    print(cols, rows, 'pause', pause['rows'], 'denial', end['rows'], 'restored', start == clear == reload)
                    assert pause['rows'][0].startswith('P') and end['rows'][0].startswith('D')
                    assert start == clear == reload

    def test_long(self):
        with shell() as (repo, api, base, _, read, replay):
            for n in range(12):
                initial = read(f'echo KEEP_{n}\r', '>')
            draft = 'git -c color.ui=false status ' + 'x' * 32735 + 'TAIL'
            assert len(draft) == 32768
            typed = read(draft, 'TAIL')
            typed_replay = replay()
            edited = read('\x01\x1b[C\x7fg\x05\x7fZ', 'TAIZ')
            edited_replay = replay()
            read('\recho NEVER > rejected.txt\rLEFTOVER', 'PAUSED')
            deny(api, base, draft[:-1] + 'Z')
            read(marker='DENIED')
            read('scratch', 'scratch')
            cleared = read('\x15')
            first, live, snapshot, changed, snapshot2, clean, restored = render(
                120, 24, initial, typed, typed_replay, edited, edited_replay, cleared, replay())
            print('32768 chars, viewport before/after', first['viewport'], clean['viewport'])
            assert first == clean == restored and live == snapshot and changed == snapshot2
            assert 'TAIZ' in ''.join(changed['rows']) and not (repo / 'rejected.txt').exists()
            assert all(x not in replay() for x in ('TAIL', 'TAIZ', 'scratch', 'LEFTOVER', 'rejected.txt'))
            read(draft + 'x\r', 'BLOCKED')
            assert not api.get(base + '/approvals').json()
            after = read('echo CLEAN_END\r', '>')
            live, restored = render(120, 24, after, replay())
            assert live == restored and [row.strip() for row in live['rows']].count('CLEAN_END') == 1


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('assertions required')
    unittest.main(verbosity=2)
