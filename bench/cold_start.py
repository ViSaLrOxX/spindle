import argparse
import hashlib
import json
import os
import pathlib
import subprocess
import tempfile
import threading
import time
from http.server import ThreadingHTTPServer

from compare import DYNAMIC_EXPECTED, DYNAMIC_SPEC, numbers
from javascript import DelayedFixture


def hash_file(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def run(exe, helper, target, mode, expected, cache=None):
    spec = json.dumps(DYNAMIC_SPEC, separators=(',', ':'))
    if mode == 'blood':
        command = [str(exe), 'extract', '--wait-until', 'load', '--spec', spec, target]
        env = os.environ
    else:
        command = [str(exe), 'render', '--allow-loopback', '--spec', spec]
        if mode.startswith('candidate'):
            command.append('--timings')
        if cache:
            command.extend(['--compile-cache', str(cache)])
        command.append(target)
        env = {**os.environ, 'SPINDLE_RENDER_SCRIPT': str(helper)}
    start = time.perf_counter()
    reply = subprocess.run(command, env=env, check=True, capture_output=True, timeout=25)
    wall = (time.perf_counter() - start) * 1000
    result = json.loads(reply.stdout)
    fields = result if mode == 'blood' else result['snapshot']['fields']
    assert fields == expected, (mode, fields, expected)
    return {'wall_ms': wall, 'phases_ms': result.get('timings_ms', {})}


class Fixtures(DelayedFixture):
    def do_GET(self):
        if self.path == '/static':
            payload = b'<!doctype html><h1>Receiving desk</h1><p id="status">In stock</p><span id="price">24.00</span>'
            self.send_response_only(200)
            self.send_header('Content-Length', str(len(payload)))
            self.send_header('Content-Type', 'text/html; charset=utf-8')
            self.end_headers()
            self.wfile.write(payload)
            return
        super().do_GET()


def main():
    ap = argparse.ArgumentParser()
    for param in ('baseline', 'baseline-helper', 'candidate', 'candidate-helper', 'blood', 'out'):
        ap.add_argument('--' + param, type=pathlib.Path, required=True)
    ap.add_argument('--runs', type=int, default=13)
    args = ap.parse_args()
    assert args.runs >= 5
    inputs = {'baseline': (args.baseline.resolve(), args.baseline_helper.resolve()), 'candidate': (args.candidate.resolve(), args.candidate_helper.resolve()), 'blood': (args.blood.resolve(), None)}
    fixture = ThreadingHTTPServer(('127.0.0.1', 0), Fixtures)
    thread = threading.Thread(target=fixture.serve_forever, daemon=True)
    thread.start()
    base = f'http://127.0.0.1:{fixture.server_port}'
    report = {'runtime': {'chrome': subprocess.check_output(['google-chrome', '--version'], text=True).strip(), 'node': subprocess.check_output(['node', '--version'], text=True).strip()}, 'fixtures': {'bare': '/static', 'scripted': '/dynamic', 'scripted_350ms_document_delay': '/dynamic-delayed'}, 'dynamic_fields': DYNAMIC_SPEC, 'expected': DYNAMIC_EXPECTED, 'runs_per_cell': args.runs, 'binaries': {mode: {'exe_sha256': hash_file(exe), 'helper_sha256': hash_file(helper) if helper else None} for mode, (exe, helper) in inputs.items()}, 'results': {}}
    inputs['candidate_cached_modules'] = inputs['candidate']
    report['binaries']['candidate_cached_modules'] = report['binaries']['candidate'].copy()
    labels = list(inputs)
    cache = tempfile.TemporaryDirectory()
    try:
        report['first_cache_build'] = run(*inputs['candidate'], base + '/dynamic', 'candidate', DYNAMIC_EXPECTED, cache.name)
        for scenario, relative in report['fixtures'].items():
            samples = {k: [] for k in labels}
            for i in range(args.runs):
                rotation = i % len(labels)
                for mode in labels[rotation:] + labels[:rotation]:
                    samples[mode].append(run(*inputs[mode], base + relative, mode, DYNAMIC_EXPECTED, cache.name if mode == 'candidate_cached_modules' else None))
            phases = samples['candidate'][0]['phases_ms'].keys()
            assert phases, 'candidate did not report startup timing'
            report['results'][scenario] = {'wall_ms': {k: numbers([r['wall_ms'] for r in v]) for k, v in samples.items()}, 'phase_summary_ms': {name: numbers([r['phases_ms'][name] for r in samples['candidate']]) for name in phases}, 'cached_phase_summary_ms': {name: numbers([r['phases_ms'][name] for r in samples['candidate_cached_modules']]) for name in phases}, 'raw': samples}
    finally:
        cache.cleanup()
        fixture.shutdown()
        fixture.server_close()
        thread.join(timeout=2)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps({k: {kind: {name: item['p50'] for name, item in v[kind].items()} for kind in ('wall_ms', 'phase_summary_ms', 'cached_phase_summary_ms')} for k, v in report['results'].items()}, indent=2))


if __name__ == '__main__':
    main()
