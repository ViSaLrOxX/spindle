import argparse
import hashlib
import json
import os
import pathlib
import platform
import statistics
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LAB = pathlib.Path(__file__).resolve().parent.parent / 'lab-native'
TYPES = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.css': 'text/css; charset=utf-8'}


class Pages(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        relative = self.path.lstrip('/')
        if relative.startswith('_lib/'):
            relative = 'gen/' + relative[5:]
        target = (LAB / relative).resolve()
        if not target.is_file() or not (target.is_relative_to(LAB / 'pages') or target.is_relative_to(LAB / 'gen')):
            self.send_error(404)
            return
        body = target.read_bytes()
        self.send_response(200)
        kind = 'application/octet-stream' if target.name.endswith('.bin.css') else TYPES.get(target.suffix, 'application/octet-stream')
        self.send_header('Content-Type', kind)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def squash(fields):
    if fields is None or any(value is None for value in fields.values()):
        return None
    return {key: ''.join(str(value).split()) for key, value in fields.items()}


def attempt(command, pick, env=None):
    start = time.perf_counter()
    try:
        reply = subprocess.run(command, capture_output=True, timeout=12, env=env)
        elapsed = 1000 * (time.perf_counter() - start)
        fields = squash(pick(json.loads(reply.stdout))) if reply.returncode == 0 else None
        return reply.returncode, fields, elapsed
    except (subprocess.TimeoutExpired, ValueError):
        return -1, None, 1000 * (time.perf_counter() - start)


def main():
    ap = argparse.ArgumentParser()
    for name in ('native', 'sandbox', 'blood', 'spindle', 'out'):
        ap.add_argument('--' + name, type=pathlib.Path, required=True)
    ap.add_argument('--runs', type=int, default=5)
    ap.add_argument('--chromium-runs', type=int, default=3)
    args = ap.parse_args()
    native, sandbox, blood, spindle = (p.resolve(strict=True) for p in (args.native, args.sandbox, args.blood, args.spindle))
    site = ThreadingHTTPServer(('127.0.0.1', 0), Pages)
    thread = threading.Thread(target=site.serve_forever, daemon=True)
    thread.start()
    address = f'127.0.0.1:{site.server_port}'
    env = {**os.environ, 'SPINDLE_RENDER_SCRIPT': str(LAB.parent / 'browser' / 'render.mjs')}
    ready = 'body[data-done]'
    pages = {}
    try:
        control = subprocess.run([str(native), '--sandbox-probe', str(sandbox), address], check=True, capture_output=True, timeout=8)
        probe = json.loads(control.stdout)
        assert probe == {'env_cleared': True, 'host_loopback_denied': True, 'host_example_file_absent': True}, probe
        for name, fields_wanted in sorted(json.loads((LAB / 'pages' / 'specs.json').read_text()).items()):
            spec = json.dumps(fields_wanted)
            url = f'http://{address}/pages/{name}.html'
            modes = {
                'native': ([str(native), '--sandbox', str(sandbox), url], lambda r: r, None),
                'blood': ([str(blood), 'extract', '--wait-for', ready, '--spec', spec, url], lambda r: r, None),
                'chromium': ([str(spindle), 'render', '--allow-loopback', '--ready', ready, '--ready-state', 'attached', '--timeout', '6s', '--spec', spec, url], lambda r: r['snapshot']['fields'], env),
            }
            trials = {mode: [attempt(*command) for _ in range(args.runs if mode != 'chromium' else args.chromium_runs)] for mode, command in modes.items()}
            truth = trials['chromium'][0][1]
            row = {'chromium_fields': truth}
            for mode, results in trials.items():
                outcomes = set()
                for code, fields, _ in results:
                    if truth is None:
                        outcomes.add('no_reference')
                    elif fields == truth:
                        outcomes.add('match')
                    elif fields is None:
                        outcomes.add('declined' if code != -1 else 'timeout')
                    else:
                        outcomes.add('wrong')
                row[mode] = {'outcome': outcomes.pop() if len(outcomes) == 1 else 'unstable', 'p50_ms': round(statistics.median(t for *_, t in results), 2)}
            pages[name] = row
            print(f"{name:18} " + '  '.join(f"{m}={row[m]['outcome']}:{row[m]['p50_ms']}" for m in modes), flush=True)
    finally:
        site.shutdown()
        site.server_close()
        thread.join(timeout=2)
    comparable = [row for row in pages.values() if row['chromium_fields'] is not None]
    totals = {}
    for mode in ('native', 'blood', 'chromium'):
        outcomes = [row[mode]['outcome'] for row in comparable]
        matched = [row[mode]['p50_ms'] for row in comparable if row[mode]['outcome'] == 'match']
        totals[mode] = {**{kind: outcomes.count(kind) for kind in sorted(set(outcomes))}, 'median_ms_where_matched': round(statistics.median(matched), 2) if matched else None}
    both = [row for row in comparable if row['native']['outcome'] == 'match' and row['blood']['outcome'] == 'match']
    routed = [row['native']['p50_ms'] + (0 if row['native']['outcome'] == 'match' else row['chromium']['p50_ms']) for row in comparable]
    totals['same_pages_native_and_blood'] = {'pages': len(both), 'native_median_ms': round(statistics.median(r['native']['p50_ms'] for r in both), 2), 'blood_median_ms': round(statistics.median(r['blood']['p50_ms'] for r in both), 2)}
    totals['native_then_chromium_fallback'] = {'median_ms': round(statistics.median(routed), 2), 'mean_ms': round(statistics.mean(routed), 2), 'chromium_only_mean_ms': round(statistics.mean(r['chromium']['p50_ms'] for r in comparable), 2)}
    report = {
        'pages_total': len(pages),
        'pages_with_chromium_reference': len(comparable),
        'runs': {'native': args.runs, 'blood': args.runs, 'chromium': args.chromium_runs},
        'comparison': 'Field values with all whitespace removed, against Chromium on the same page. Pages set data-done on body when finished. Fresh processes. Fallback cost is the native attempt plus a separate Chromium run; no router exists yet.',
        'isolation_smoke': probe,
        'sha256': {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in (native, blood, spindle)},
        'platform': platform.platform(),
        'totals': totals,
        'pages': pages,
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps(totals, indent=2))


if __name__ == '__main__':
    main()
