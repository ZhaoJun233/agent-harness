"""Dual-track visible semantics, causal timeline, and symmetric sample acceptance."""

import json, os, re, socket, sqlite3, sys, time, unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path

from websockets.exceptions import InvalidStatus
from websockets.sync.client import connect

from current_overlay import deny, render, shell
from current_transport import approval, channel, close_frame, complete, hook, receive
from local_daemon import ORIGIN, daemon, until, workspace

EVIDENCE: dict[str, object] = {}
PROBE_SRC = (
    "import os, sys\n"
    "dim = lambda: '{0}x{1}'.format(*os.get_terminal_size())\n"
    "print('READY:' + dim(), flush=True)\n"
    "for line in sys.stdin:\n"
    "    p = line.strip().split()\n"
    "    if p and p[0] == 'size':\n"
    "        m = dim()\n"
    "        open('observed.txt', 'a', encoding='utf-8').write(f'{p[1]}:{m}\\n')\n"
    "        print(f'DIM#{p[1]}:{m}', flush=True)\n"
    "    elif p == ['uni']:\n"
    "        print('UNI:中文✓', flush=True)\n"
    "    else:\n"
    "        print('GOT:' + line.strip(), flush=True)\n"
)


def _us(start_ns: int) -> int:
    return (time.monotonic_ns() - start_ns) // 1000


def _ws_reject(api, target: str, *, ticket: str | None = None, origin: str = ORIGIN, extra: str = '') -> int:
    tok = ticket if ticket is not None else api.post('/api/auth/ws-ticket').raise_for_status().json()['ticket']
    url = f'ws://127.0.0.1:{api.base_url.port}{target}?ticket={tok}{extra}'
    try:
        with connect(url, origin=origin, proxy=None, open_timeout=5, close_timeout=5):
            raise AssertionError(f'expected handshake rejection for {target}')
    except InvalidStatus as err:
        return err.response.status_code


def _audit_groups(repo: Path) -> list[list[tuple[str, str, str]]]:
    uri = (repo.parent / 'state' / 'audit.db').as_uri() + '?mode=ro'
    with closing(sqlite3.connect(uri, uri=True)) as db:
        rows = db.execute('SELECT hex(correlation_id), action, result, reason_code FROM events ORDER BY utc_ms ASC').fetchall()
    groups: dict[str, list[tuple[str, str, str]]] = {}
    for cid, action, result, reason in rows:
        groups.setdefault(cid, []).append((action, result, reason))
    return sorted(groups.values())


class VisibleSemanticsAcceptance(unittest.TestCase):
    def test_bidirectional_ws_close_and_reconnect_rejection(self):
        rec: dict[str, object] = {'server_1003': {}, 'client_close': {}, 'rejections': {}}
        with workspace() as repo, daemon(repo) as (_, api, base):
            ws_id = base.split('/')[-1]
            for name, lane in [('terminal', base), ('events', None)]:
                with channel(api, lane) as stream:
                    stream.send(b'\x01')
                    close_frame(stream, 1003, 'Text frames only')
                    rec['server_1003'][name] = {'code': 1003, 'reason': 'Text frames only', 'rcvd_then_sent': True}
            for name, lane in [('terminal', base), ('events', None)]:
                stream = channel(api, lane)
                stream.close(1000, 'Client done')
                sent = stream.protocol.close_sent
                assert sent is not None and sent.code == 1000 and sent.reason == 'Client done'
                rec['client_close'][name] = {'sent_code': sent.code, 'sent_reason': sent.reason,
                                             'rcvd_code': stream.protocol.close_rcvd.code if stream.protocol.close_rcvd else None,
                                             'observed_close_code': stream.close_code}
            used = api.post('/api/auth/ws-ticket').raise_for_status().json()['ticket']
            with connect(f'ws://127.0.0.1:{api.base_url.port}/ws/events?ticket={used}',
                         origin=ORIGIN, proxy=None, open_timeout=5, close_timeout=5):
                pass
            reused = _ws_reject(api, '/ws/events', ticket=used)
            bad_origin = _ws_reject(api, '/ws/events', origin='http://evil.example')
            bad_pid = _ws_reject(api, '/ws/events', extra='&parent_pid=999999')
            assert (reused, bad_origin, bad_pid) == (401, 403, 403)
            with channel(api, base) as stream:
                assert api.delete(base).raise_for_status().json()['closed'] is True
                close_frame(stream, 1000, 'Workspace closed')
            closed_ws = _ws_reject(api, f'/ws/terminal/{ws_id}/agent-1')
            assert closed_ws == 403
            rec['workspace_close'] = {'code': 1000, 'reason': 'Workspace closed', 'rcvd_then_sent': True}
            rec['rejections'] = {'reused_ticket': reused, 'untrusted_origin': bad_origin,
                                 'mismatched_parent_pid': bad_pid, 'closed_workspace': closed_ws}
        EVIDENCE['ws_close_and_reconnect'] = rec
        print('ws_close_and_reconnect', json.dumps(rec, ensure_ascii=False))

    def test_async_terminal_resize_convergence(self):
        with workspace() as repo, daemon(repo) as (_, api, base):
            (repo / 'size_probe.py').write_text(PROBE_SRC, encoding='utf-8')
            agent = base + '/agents/agent-1'
            with channel(api, base) as prep:
                prep.send(json.dumps({'type': 'resize', 'cols': 95, 'rows': 32}))
            req = {'preset_id': 'custom', 'custom_cmd': 'python -u size_probe.py', 'use_worktree': False}
            api.post(agent + '/start', json=req).raise_for_status()
            stages, seq = [], 0
            try:
                trace: list[str] = []
                with channel(api, base) as term:
                    receive(term, 'READY:95x32', trace)
                    for cols, rows in [(83, 27), (104, 29)]:
                        t0, samples, target = time.monotonic_ns(), [], f'{cols}x{rows}'
                        term.send(json.dumps({'type': 'resize', 'cols': cols, 'rows': rows}))
                        for _ in range(12):
                            seq += 1
                            term.send(json.dumps({'type': 'input', 'data': f'size {seq}\r'}))
                            got = receive(term, rf'DIM#{seq}:(\d+x\d+)', trace).group(1)
                            samples.append({'seq': seq, 'dim': got, 'offset_us': _us(t0)})
                            if got == target:
                                break
                            time.sleep(0.03)
                        assert samples[-1]['dim'] == target, samples
                        stages.append({'target': target, 'probes': samples})
                    term.send(json.dumps({'type': 'input', 'data': 'hello\r'}))
                    receive(term, 'GOT:hello', trace)
                    term.send(json.dumps({'type': 'input', 'data': 'uni\r'}))
                    receive(term, 'UNI:中文✓', trace)
                with channel(api, base) as replay:
                    snapshot = replay.recv(timeout=5)
                assert snapshot == ''.join(trace)
                observed = (repo / 'observed.txt').read_text(encoding='utf-8').splitlines()
                visible = '\n'.join(render(104, 29, snapshot)[0]['rows'])
                painted = [f'{n}:{d}' for n, d in re.findall(r'DIM#(\d+):(\d+x\d+)', visible)]
                assert painted == observed and observed[-1].endswith(':104x29')
                assert visible.count('GOT:hello') == 1 and visible.count('UNI:中文✓') == 1
                EVIDENCE['resize_convergence'] = {'initial': '95x32', 'stages': stages, 'child_observed': observed,
                                                  'xterm_painted': painted, 'live_replay_equal': True}
                print('resize_convergence', json.dumps(EVIDENCE['resize_convergence'], ensure_ascii=False))
            finally:
                api.post(agent + '/kill').raise_for_status()

    def test_approval_causal_timeline(self):
        t0, records = time.monotonic_ns(), []
        with workspace() as repo, daemon(repo) as (_, api, base), channel(api) as stream:
            path, pending = base + '/approvals', []
            with ThreadPoolExecutor(max_workers=2) as pool:
                for val in ['false', 'true']:
                    cmd, t_sub = f'git -c color.ui={val} status', _us(t0)
                    fut = pool.submit(complete, api, hook(api, repo, cmd))
                    item, t_req = approval(stream, base, 'required'), _us(t0)
                    listed, t_pend = api.get(path).raise_for_status().json(), _us(t0)
                    assert item in listed and item['command'] == cmd and item['approved'] is None
                    pending.append((item, fut, {'request_id': item['request_id'], 't_submit_us': t_sub,
                                                't_required_us': t_req, 't_pending_us': t_pend}))
                assert pending[0][0]['request_id'] != pending[1][0]['request_id']
                for allowed in [True, False]:
                    assert not any(f.done() for _, f, _ in pending)
                    item, fut, rec = pending.pop()
                    route, t_dec = f"{path}/{item['request_id']}", _us(t0)
                    ack_ns, reply = complete(api, api.build_request('POST', route, json={'approved': allowed}))
                    chk_ns, res = fut.result(timeout=5)
                    resolved, t_res = approval(stream, base, 'resolved'), _us(t0)
                    late, t_late = api.post(route, json={'approved': not allowed}).status_code, _us(t0)
                    t_ack, t_chk = (ack_ns - t0) // 1000, (chk_ns - t0) // 1000
                    assert rec['t_submit_us'] <= rec['t_required_us'] <= rec['t_pending_us'] < t_dec
                    assert t_dec <= min(t_ack, t_chk) and t_dec <= t_res <= t_late
                    assert res['allowed'] is allowed and reply == dict(item, approved=allowed) == resolved and late == 404
                    rec.update(kind='approved' if allowed else 'denied', t_decide_us=t_dec, t_ack_us=t_ack,
                               t_hook_us=t_chk, t_resolved_us=t_res, t_late_404_us=t_late, late_status=late)
                    records.append(rec)
            req = hook(api, repo, 'git -c color.ui=false status')
            hdrs = b''.join(k + b': ' + v + b'\r\n' for k, v in req.headers.raw)
            t_sub = _us(t0)
            with socket.create_connection(('127.0.0.1', api.base_url.port), timeout=5) as raw:
                raw.sendall(b'POST /api/policy/check HTTP/1.1\r\n' + hdrs + b'\r\n' + req.content)
                item, t_req = approval(stream, base, 'required'), _us(t0)
                assert api.get(path).raise_for_status().json() == [item]
                t_pend = t_disc = _us(t0)
            resolved, t_rev = approval(stream, base, 'resolved'), _us(t0)
            late, t_late = api.post(f"{path}/{item['request_id']}", json={'approved': True}).status_code, _us(t0)
            assert resolved == dict(item, approved=False) and api.get(path).json() == [] and late == 404
            assert t_sub <= t_req <= t_pend <= t_disc <= t_rev <= t_late
            records.append({'request_id': item['request_id'], 'kind': 'disconnect_revoked', 't_submit_us': t_sub,
                            't_required_us': t_req, 't_pending_us': t_pend, 't_disconnect_us': t_disc,
                            't_revoked_us': t_rev, 't_late_404_us': t_late, 'late_status': late})
            audit = _audit_groups(repo)
            expected = sorted([
                [('git_config_override', 'pending', 'requested'), ('git_config_override', 'approved', 'decision')],
                [('git_config_override', 'pending', 'requested'), ('git_config_override', 'denied', 'decision')],
                [('git_config_override', 'pending', 'requested'), ('git_config_override', 'denied', 'cancelled')],
            ])
            assert audit == expected, audit
            EVIDENCE['approval_causal_timeline'] = {'records': records, 'audit_groups': audit}
            print('approval_causal_timeline', json.dumps(EVIDENCE['approval_causal_timeline'], ensure_ascii=False))

    def test_shell_partial_edit_overlay_denial_and_visible_text(self):
        with shell() as (repo, api, base, _, read, replay):
            read('echo BEFORE_DENY\r', 'BEFORE_DENY')
            paused_wire = read('git -c color.ui=false status --short\recho DISCARDED_TAIL\r', 'PAUSED')
            assert '\x1b[?1049h' in paused_wire
            read('echo FROZEN_WRITE > frozen.txt\r')
            deny(api, base, 'git -c color.ui=false status --short')
            denied_wire = read(marker='DENIED')
            read('\x15')
            final_wire = read('echo AFTER_DENY\r', 'AFTER_DENY')
            paused, denied, live, replayed = render(120, 24, paused_wire, denied_wire, final_wire, replay())
            live_rows = [row.rstrip() for row in live['rows']]
            replay_rows = [row.rstrip() for row in replayed['rows']]
            live_text, replay_text = '\n'.join(live_rows), '\n'.join(replay_rows)
            assert '[Policy PAUSED]' in '\n'.join(paused['rows']) and '[Policy DENIED]' in '\n'.join(denied['rows'])
            assert live_rows == replay_rows and live_rows.count('BEFORE_DENY') == live_rows.count('AFTER_DENY') == 1
            assert all(w not in live_text and w not in replay_text for w in ('Policy', 'DISCARDED_TAIL', 'FROZEN_WRITE'))
            assert not (repo / 'frozen.txt').exists() and api.get(base + '/approvals').json() == []
            review = api.get(base + '/agents/agent-1/review').raise_for_status().json()['text']
            assert '\x1b' not in review and review.index('[Policy PAUSED]') < review.index('[Policy DENIED]') < review.index('AFTER_DENY')
            assert all(w not in review for w in ('DISCARDED_TAIL', 'FROZEN_WRITE'))
        with shell() as (_, api, base, _, read, replay):
            path = base + '/approvals'
            read('echo preview-draft-only', 'preview-draft-only')
            assert api.get(path).raise_for_status().json() == []
            read('\x15cd .\r', 'PAUSED')
            first, = until(lambda: api.get(path).raise_for_status().json())
            assert first['command'] == 'cd .' and first['action_type'] == 'shell_context'
            assert api.post(f"{path}/{first['request_id']}", json={'approved': True}).raise_for_status().json()['approved'] is True
            read(marker='>')
            read('echo context-next\r', 'PAUSED')
            second, = until(lambda: api.get(path).raise_for_status().json())
            assert second['request_id'] != first['request_id'] and second['command'] == 'echo context-next'
            assert api.post(f"{path}/{second['request_id']}", json={'approved': False}).raise_for_status().json()['approved'] is False
            read(marker='DENIED')
            read('\x15')
            assert 'preview-draft-only' not in replay()
            EVIDENCE['shell_visible_semantics'] = {'alt_screen_overlay_used': True, 'live_equals_replay_rows': True,
                                                   'frozen_file_absent': True, 'review_clean_ordered': True,
                                                   'partial_edit_isolated': True, 'shell_context_propagated': True}
            print('shell_visible_semantics', json.dumps(EVIDENCE['shell_visible_semantics'], ensure_ascii=False))


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('assertions required')
    report, args = os.environ.get('LOCKBAY_EVIDENCE_JSON'), sys.argv[:]
    if '--report' in args:
        idx = args.index('--report')
        report = args[idx + 1]
        del args[idx:idx + 2]
    runner = unittest.main(argv=args, verbosity=2, exit=False)
    if report:
        out = Path(report)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(EVIDENCE, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
    raise SystemExit(0 if runner.result.wasSuccessful() else 1)
