"""Local backup and stopped restore of one Lockbay task board and the shared audit log."""

import argparse
import importlib.util
import json
import os
import shutil
import sqlite3
import tempfile
import uuid
from contextlib import ExitStack, closing
from pathlib import Path


def _load_restore():
    if __package__:
        from . import lockbay_restore
        return lockbay_restore
    path = Path(__file__).resolve().with_name('lockbay_restore.py')
    spec = importlib.util.spec_from_file_location('lockbay_restore', path)
    if spec is None or spec.loader is None:
        raise ImportError(f'Cannot load {path}')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


_restore = _load_restore()
SUFFIXES = _restore.SUFFIXES
check = _restore.check
digest = _restore.digest
recover = _restore.recover
recovery_targets = _restore.recovery_targets
regular = _restore.regular


def family(db):
    for suffix in SUFFIXES:
        path = db.with_name(db.name + suffix)
        if os.path.lexists(path):
            yield regular(path)


def paths(repo, data):
    boards = []
    for zone in ('.harness', '.lockbay'):
        folder = repo / zone
        check(not folder.is_symlink() and not folder.is_junction(), 'Redirected workspace state')
        db = folder / 'blackboard.db'
        if list(family(db)):
            boards.append(regular(db))
    check(len(boards) == 1, 'Missing or ambiguous board')
    return boards[0], regular(data / 'audit.db')


def lock(stack, path):
    handle = stack.enter_context(regular(path).open('r+b'))
    try:
        if os.name == 'nt':
            import msvcrt
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError as error:
        raise RuntimeError(f'Cannot lock {path.name}, stop all instances first') from error


def validate(path):
    with closing(sqlite3.connect(path.as_uri() + '?mode=ro&immutable=1', uri=True)) as db:
        db.execute('PRAGMA trusted_schema=OFF')
        check(db.execute('PRAGMA integrity_check').fetchall() == [('ok',)], 'Integrity check failed')
        if path.name == 'audit.db':
            check(db.execute('PRAGMA user_version').fetchone() == (1,), 'Unknown audit schema')
            check([r[1] for r in db.execute('PRAGMA table_info(events)')] == [
                'utc_ms', 'event_id', 'correlation_id', 'action', 'result', 'reason_code', 'reuse_scope'],
                'Unexpected audit fields')
        else:
            db.execute('SELECT task_id,status,execution_ns,verification_ns FROM tasks LIMIT 0')
            db.execute('SELECT task,tokens,currency,minor FROM meter_limits LIMIT 0')
            db.execute('SELECT request_id,task,attempt,tokens,currency,minor FROM meter_requests LIMIT 0')


def snapshot(sources, folder):
    with ExitStack() as stack:
        connections = []
        # Pin both snapshots without blocking WAL writers. Reject a board
        # commit between the two pins. Keep the observer on the same handle.
        def reader(path):
            return stack.enter_context(closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)))
        observer = reader(sources[0])
        for path in sources:
            db = reader(path)
            db.execute('PRAGMA trusted_schema=OFF')
            connections.append(db)
        for attempt in range(8):
            version = observer.execute('PRAGMA data_version').fetchone()
            for db in connections:
                db.execute('BEGIN')
                db.execute('SELECT count(*) FROM sqlite_schema').fetchone()
            if version == observer.execute('PRAGMA data_version').fetchone():
                break
            for db in reversed(connections):
                db.rollback()
            print('Board changed, discarded both pins', attempt + 1)
        else:
            raise ValueError('Board changed, retry backup')
        # Default audit journal is DELETE. Release its read lock first.
        for path, source in reversed(list(zip(sources, connections))):
            out = folder / path.name
            with closing(sqlite3.connect(out)) as dest:
                journal = source.execute('PRAGMA journal_mode').fetchone()[0]
                source.backup(dest)
                source.rollback()
                if journal == 'wal':
                    check(dest.execute('PRAGMA journal_mode=WAL').fetchone() == ('wal',), 'Busy backup')
                    check(dest.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()[0] == 0, 'Busy WAL')
            check(list(family(out)) == [out], 'Backup still has companion files')
            validate(out)


def backup(mode, sources, folder):
    folder.mkdir(mode=0o700)
    files = [file for db in sources for file in family(db)]
    print(mode, 'source files', [f.name for f in files])
    if mode == 'cold':
        raw = folder / 'raw'
        raw.mkdir(mode=0o700)
        for file in files:
            shutil.copyfile(file, raw / file.name)
        # Recover the copy only. Never reuse a saved shared-memory index.
        with tempfile.TemporaryDirectory(dir=folder) as private:
            for file in files:
                if not file.name.endswith('-shm'):
                    shutil.copyfile(raw / file.name, Path(private) / file.name)
            for source in sources:
                with closing(sqlite3.connect(Path(private) / source.name)) as db:
                    db.execute('PRAGMA trusted_schema=OFF')
                    db.execute('SELECT count(*) FROM sqlite_schema').fetchone()
            snapshot([Path(private) / db.name for db in sources], folder)
    else:
        snapshot(sources, folder)
    manifest = dict(mode=mode, targets=list(map(str, sources)),
                    hashes={db.name: digest(folder / db.name) for db in sources})
    (folder / 'manifest.json').write_text(json.dumps(manifest), encoding='utf-8')


def restore(targets, folder):
    manifest = json.loads(regular(folder / 'manifest.json').read_text(encoding='utf-8'))
    check(manifest['targets'] == list(map(str, targets)), 'Target mismatch')
    journal = folder / '.restore.json'
    check(not os.path.lexists(journal), 'Restore recovery required')
    staged = []
    batch = '.before-' + uuid.uuid4().hex
    with ExitStack() as stack:
        for target in targets:
            old = target.parent / batch
            old.mkdir(mode=0o700)
            print('Keep previous family in', old)
            temp = Path(stack.enter_context(tempfile.TemporaryDirectory(dir=old))) / target.name
            shutil.copyfile(regular(folder / target.name), temp)
            check(digest(temp) == manifest['hashes'][target.name], 'Digest mismatch')
            validate(temp)
            staged.append(temp)
        families = []
        for target in targets:
            old = target.parent / batch
            originals = {file.name: digest(file) for file in family(target)}
            families.append(dict(target=target.name, parent=target.parent.name, batch=batch, originals=originals))
        temporary = folder / '.restore.json.tmp'
        with temporary.open('x', encoding='utf-8') as stream:
            json.dump(dict(targets=list(map(str, targets)), families=families), stream)
            stream.flush()
            os.fsync(stream.fileno())
        temporary.replace(journal)
        try:
            for target in targets:
                for file in list(family(target)):
                    old = file.parent / batch / file.name
                    file.rename(old)
            for temp, target in zip(staged, targets):
                temp.rename(target)
                validate(target)
        except BaseException:
            recover(targets, folder)
            raise
        else:
            journal.unlink()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=['hot', 'cold', 'restore', 'recover'])
    for field in ('repo', 'data', 'folder'):
        parser.add_argument(field, type=Path)
    args = parser.parse_args()
    repo, data = args.repo.resolve(strict=True), args.data.resolve(strict=True)
    folder = args.folder.resolve()
    check(not any(folder.is_relative_to(root) for root in (repo, data)), 'Use a separate backup location')
    check(data not in (repo / '.harness', repo / '.lockbay'), 'Use a dedicated data directory')
    with ExitStack() as stack:
        if args.mode != 'hot':
            lock(stack, data / 'daemon.lock')
            lock(stack, repo / '.harness/workspace.lock')
        if args.mode == 'recover':
            recover(recovery_targets(repo, data, folder), folder)
        elif args.mode == 'restore':
            sources = paths(repo, data)
            restore(sources, folder)
        else:
            sources = paths(repo, data)
            backup(args.mode, sources, folder)
    print(args.mode, 'blackboard.db and audit.db integrity_check ok')


if __name__ == '__main__':
    os.umask(0o077)
    main()
