"""Recover both database families after a process dies between directories."""

import hashlib
import sqlite3
import sys
import unittest
from contextlib import closing
from pathlib import Path

from current_audit import seed
from current_backup import command, create, paths, sample
from current_budget_restart import workspace
from current_metering import instance


KEEP = '''
import os, sqlite3, sys
dbs = [sqlite3.connect(path) for path in sys.argv[1:]]
for db in dbs:
    assert db.execute('PRAGMA journal_mode=WAL').fetchone() == ('wal',)
print('ready', flush=True)
sys.stdin.read(1)
dbs[0].execute("UPDATE tasks SET title=title||' dirty'").connection.commit()
dbs[1].execute("INSERT INTO events VALUES(CAST(strftime('%s','now') AS INTEGER)*1000,randomblob(16),randomblob(16),'stop','stopped','kill','none')").connection.commit()
print('mutated', flush=True)
sys.stdin.read(1)
os._exit(0)
'''


def family_hashes(pair):
    result = {}
    for path in pair:
        for suffix in ('', '-wal', '-shm'):
            member = path.with_name(path.name + suffix)
            assert member.is_file() and member.stat().st_size > 0
            result[member.name] = hashlib.sha256(member.read_bytes()).hexdigest()
    return result


def crash_between(repo, backup, pair):
    script = repo.parent / 'interrupt_restore.py'
    script.write_text('''
import os, runpy
from pathlib import Path
import sys
restore = runpy.run_path(sys.argv[1])['restore']
original = Path.rename
def interrupt(path, destination):
    if destination.name == 'audit.db' and destination.parent.name.startswith('.before-'):
        os._exit(81)
    return original(path, destination)
Path.rename = interrupt
restore([Path(sys.argv[3]), Path(sys.argv[4])], Path(sys.argv[2]))
''', encoding='utf-8')
    import subprocess
    result = subprocess.run([sys.executable, '-B', script, Path(__file__).parents[2] / 'scripts/lockbay_backup.py',
                             backup, *pair], capture_output=True, timeout=20)
    assert result.returncode == 81, (result.returncode, result.stderr)
    assert (backup / '.restore.json').is_file()
    print('restore worker crashed with exit 81 after board moved, before audit move')
    command(repo, 'recover', backup)


class RestoreCrash(unittest.TestCase):
    def test_cross_directory_process_death(self):
        with workspace() as repo:
            board, audit = paths(repo)
            backup = repo.parent / 'snapshot'
            (repo.parent / 'state').mkdir()
            with closing(sqlite3.connect(audit)) as db, db:
                db.execute('''CREATE TABLE events(
                    utc_ms INTEGER NOT NULL CHECK(utc_ms >= 0),
                    event_id BLOB PRIMARY KEY CHECK(length(event_id)=16),
                    correlation_id BLOB NOT NULL CHECK(length(correlation_id)=16),
                    action TEXT NOT NULL CHECK(action IN ('stop')),
                    result TEXT NOT NULL CHECK(result IN ('stopped')),
                    reason_code TEXT NOT NULL CHECK(reason_code IN ('kill')),
                    reuse_scope TEXT NOT NULL CHECK(reuse_scope IN ('none'))
                ) STRICT, WITHOUT ROWID''')
                db.execute('PRAGMA user_version=1')
            seed(audit, 0)
            with instance(repo, restart=True, enabled=False) as (ctx, headers):
                create(ctx, headers)
            baseline = sample([board, audit])
            command(repo, 'hot', backup)
            # Hold both WALs open while committing writes newer than the recovery point.
            import subprocess
            child = subprocess.Popen([sys.executable, '-B', '-c', KEEP, board, audit],
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE)
            assert child.stdout.readline().strip() == b'ready'
            child.stdin.write(b'write\n')
            child.stdin.flush()
            assert child.stdout.readline().strip() == b'mutated'
            child.stdin.write(b'exit\n')
            child.stdin.close()
            assert child.wait(timeout=10) == 0
            child.stdout.close()
            dirty = sample([board, audit])
            assert len(dirty[0]) == len(baseline[0]) and len(dirty[3]) == len(baseline[3]) + 1
            raw = family_hashes([board, audit])
            crash_between(repo, backup, [board, audit])
            recovered = family_hashes([board, audit])
            assert raw == recovered
            assert sample([board, audit]) == dirty
            assert not (backup / '.restore.json').exists()
            with instance(repo, restart=True, enabled=False) as (ctx, headers):
                assert sample([board, audit]) == dirty
                assert len(ctx[1].get(ctx[2] + '/tasks').raise_for_status().json()) == 1
            print('recovered six dirty originals byte-identically; both DBs valid; concurrent writes retained')


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('assertions required')
    unittest.main(verbosity=2)
