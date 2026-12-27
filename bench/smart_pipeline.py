import argparse
import hashlib
import json
import os
import pathlib
import selectors
import subprocess
import threading
import time
from contextlib import contextmanager
from http.server import ThreadingHTTPServer
from urllib.parse import urlsplit

from compare import numbers
from fixture import Fixture

SPEC = '{"stock":"#status[data-ready]","price":"#price"}'
DYNAMIC = {'stock': 'In stock', 'price': '24.00'}
STATIC = {'stock': 'On shelf', 'price': '18.00'}


class Neighbors(Fixture):
    def do_GET(self):
        path = urlsplit(self.path).path
        if not path.startswith('/neighbor/'):
            return super().do_GET()
        delay = path.rsplit('/', 1)[1]
        if delay == 'held':
            self.server.entered.set()
            if not self.server.release.wait(12):
                return self.send_error(504)
        else:
            time.sleep(int(delay) / 1000)
        body = b'<h1>Neighbor</h1><p id="status" data-ready>On shelf</p><p id="price">18.00</p>'
        self.send_response_only(200)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            if delay != 'held':
                raise


@contextmanager
def site():
    server = ThreadingHTTPServer(('127.0.0.1', 0), Neighbors)
    server.entered = threading.Event()
    server.release = threading.Event()
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server, f'http://127.0.0.1:{server.server_port}'
    finally:
        server.release.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def process(exe, helper, urls):
    args = [str(exe), 'smart', '--allow-loopback', '--workers', '2', '--timeout', '11s', '--spec', SPEC, '--require', 'stock', *urls]
    return subprocess.Popen(args, env={**os.environ, 'SPINDLE_RENDER_SCRIPT': str(helper)}, stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0)


def row_matches(row, target, mode, fields):
    assert row['url'] == target and row['mode'] == mode and row['fields'] == fields and 'error' not in row, row


def first_line(child, timeout):
    with selectors.DefaultSelector() as ready:
        ready.register(child.stdout, selectors.EVENT_READ)
        if not ready.select(timeout):
            raise AssertionError('the first ordered result did not arrive while its neighbor was held')
    line = child.stdout.readline()
    if not line:
        raise AssertionError(f'smart closed before its first row: {child.communicate(timeout=4)[1].decode()}')
    return json.loads(line)


def reap(child):
    if child.poll() is None:
        child.terminate()
        try:
            child.communicate(timeout=6)
        except subprocess.TimeoutExpired:
            child.kill()
            child.communicate(timeout=4)


def verify(exe, helper):
    with site() as (_, base), site() as (server, neighbor):
        urls = [base+'/dynamic', neighbor+'/neighbor/held']
        child = process(exe, helper, urls)
        try:
            assert server.entered.wait(5), 'parallel static fetch never reached the held neighbor'
            first = first_line(child, 8)
            row_matches(first, urls[0], 'rendered', DYNAMIC)
            assert first['fallback_for'] == ['stock']
            server.release.set()
            remaining, errors = child.communicate(timeout=8)
            assert child.returncode == 0, errors.decode()
            rows = [json.loads(line) for line in remaining.splitlines()]
            assert len(rows) == 1, rows
            row_matches(rows[0], urls[1], 'static', STATIC)
        finally:
            server.release.set()
            reap(child)


def verify_static_and_cancel(exe, helper):
    with site() as (_, base), site() as (server, neighbor):
        urls = [base+'/neighbor/0', neighbor+'/neighbor/held']
        child = process(exe, helper.with_name('nonexistent-render-helper.mjs'), urls)
        try:
            assert server.entered.wait(5), 'the second static fetch did not start'
            row_matches(first_line(child, 5), urls[0], 'static', STATIC)
            child.terminate()
            remaining, errors = child.communicate(timeout=5)
            assert child.returncode == 1 and b'context canceled' in errors and not remaining, (child.returncode, remaining, errors)
            print('PASS static output does not need the renderer; interruption stops waiting for its neighbor')
        finally:
            server.release.set()
            reap(child)


def sample(exe, helper, urls):
    start = time.perf_counter()
    child = process(exe, helper, urls)
    try:
        row_matches(first_line(child, 20), urls[0], 'rendered', DYNAMIC)
        first_ms = 1000 * (time.perf_counter() - start)
        row_matches(first_line(child, 20), urls[1], 'static', STATIC)
        last_ms = 1000 * (time.perf_counter() - start)
        remaining, errors = child.communicate(timeout=5)
        assert child.returncode == 0 and not remaining, (child.returncode, remaining, errors.decode())
        return {'first_row_ms': first_ms, 'last_row_ms': last_ms, 'exit_ms': 1000 * (time.perf_counter() - start)}
    finally:
        reap(child)


def fingerprint(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--candidate', type=pathlib.Path, required=True)
    p.add_argument('--candidate-helper', type=pathlib.Path, required=True)
    p.add_argument('--baseline', type=pathlib.Path)
    p.add_argument('--baseline-helper', type=pathlib.Path)
    p.add_argument('--out', type=pathlib.Path)
    p.add_argument('--runs', type=int, default=11)
    args = p.parse_args()
    candidate = (args.candidate.resolve(), args.candidate_helper.resolve())
    verify(*candidate)
    print('PASS rendered first row arrives before the second origin responds; the static row follows in input order')
    verify_static_and_cancel(*candidate)
    if args.out is None:
        return
    if not args.baseline or not args.baseline_helper or args.runs < 5:
        p.error('timing requires both baseline paths and at least 5 runs')
    engines = {'baseline': (args.baseline.resolve(), args.baseline_helper.resolve()), 'candidate': candidate}
    results = {}
    with site() as (_, base), site() as (_, neighbor):
        for delay in (0, 650, 1200):
            urls = [base+'/dynamic', neighbor+f'/neighbor/{delay}']
            raw = {label: [] for label in engines}
            for i in range(args.runs):
                labels = list(engines)
                for label in (labels if i % 2 == 0 else labels[::-1]):
                    raw[label].append(sample(*engines[label], urls))
            results[str(delay)] = {'raw': raw, 'summary_ms': {label: {key: numbers([row[key] for row in trials]) for key in trials[0]} for label, trials in raw.items()}}
    report = {'fixture': 'Two smart CLI inputs with two static workers: the first document needs JavaScript; the second document is static with a controlled origin delay. Loopback, fresh processes, alternating order.',
              'runs_per_cell': args.runs, 'browser': subprocess.check_output(['google-chrome', '--version'], text=True).strip(), 'node': subprocess.check_output(['node', '--version'], text=True).strip(),
              'binaries': {label: {'exe_sha256': fingerprint(exe), 'helper_sha256': fingerprint(helper)} for label, (exe, helper) in engines.items()}, 'neighbor_delay_ms': results}
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps({delay: {label: {key: round(values['p50'], 1) for key, values in row.items()} for label, row in shape['summary_ms'].items()} for delay, shape in results.items()}, indent=2))


if __name__ == '__main__':
    main()
