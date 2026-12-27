import argparse
import hashlib
import json
import os
import pathlib
import platform
import subprocess
import threading
import time
from http.server import ThreadingHTTPServer

from compare import DYNAMIC_EXPECTED, DYNAMIC_SPEC, numbers, service
from fixture import Fixture
from resident import serving


class DelayedFixture(Fixture):
    def do_GET(self):
        if self.path == '/dynamic-delayed':
            time.sleep(.35)
            self.path = '/dynamic'
        super().do_GET()


def one_shot(binary, target, helper=None):
    spec = json.dumps(DYNAMIC_SPEC, separators=(',', ':'))
    if helper:
        args = [str(binary), 'render', '--allow-loopback', '--spec', spec, target]
        env = {**os.environ, 'SPINDLE_RENDER_SCRIPT': str(helper)}
    else:
        args = [str(binary), 'extract', '--wait-until', 'load', '--spec', spec, target]
        env = None
    start = time.perf_counter()
    result = subprocess.run(args, check=True, capture_output=True, timeout=30, env=env)
    elapsed = (time.perf_counter() - start) * 1000
    payload = json.loads(result.stdout)
    fields = payload['snapshot']['fields'] if helper else payload
    assert fields == DYNAMIC_EXPECTED, (binary, fields)
    return elapsed


def resident(port, target, blood=False):
    import http.client
    params = {'url': target, 'spec': DYNAMIC_SPEC}
    path = '/v1/render-extract'
    if blood:
        params.update(javascript=True, wait_until='load')
        path = '/v1/extract'
    link = http.client.HTTPConnection('127.0.0.1', port, timeout=30)
    try:
        start = time.perf_counter()
        link.request('POST', path, body=json.dumps(params), headers={'Content-Type': 'application/json'})
        response = link.getresponse()
        body = response.read()
        elapsed = (time.perf_counter() - start) * 1000
        assert response.status == 200 and json.loads(body) == DYNAMIC_EXPECTED, (response.status, body)
        return elapsed
    finally:
        link.close()


def main():
    ap = argparse.ArgumentParser()
    for name in ['base', 'base-helper', 'next', 'next-helper', 'blood', 'out']:
        ap.add_argument('--' + name, type=pathlib.Path, required=True)
    ap.add_argument('--cold', type=int, default=11)
    ap.add_argument('--warm', type=int, default=30)
    cli = ap.parse_args()
    assert cli.cold > 0 and cli.warm > 0
    fixture = ThreadingHTTPServer(('127.0.0.1', 0), DelayedFixture)
    thread = threading.Thread(target=fixture.serve_forever, daemon=True)
    thread.start()
    url = f'http://127.0.0.1:{fixture.server_port}'
    engines = {'spindle_0_1_0': (cli.base.resolve(), cli.base_helper.resolve()), 'spindle_0_1_1': (cli.next.resolve(), cli.next_helper.resolve()), 'blood_0_1_3': (cli.blood.resolve(), None)}
    cold, warm = {}, {}
    labels = list(engines)
    try:
        for scenario, source in {'loopback_no_added_delay': '/dynamic', 'loopback_350ms_document_delay': '/dynamic-delayed'}.items():
            cold[scenario] = {engine: [] for engine in engines}
            for i in range(cli.cold):
                for label in labels[i % 3:] + labels[:i % 3]:
                    binary, helper = engines[label]
                    cold[scenario][label].append(one_shot(binary, url + source, helper))
        os.environ['SPINDLE_RENDER_SCRIPT'] = str(cli.next_helper.resolve())
        with serving(cli.next.resolve()) as (spindle, _), service(cli.blood.resolve(), 'blood', 1, 10000) as (blood, _):
            candidates = {'spindle_0_1_1': (spindle, False), 'blood_0_1_3': (blood, True)}
            warm['first_request_ms'] = {engine: resident(port, url + '/dynamic', is_blood) for engine, (port, is_blood) in candidates.items()}
            warm['warmup_ms'] = {engine: [resident(port, url + '/dynamic', is_blood) for _ in range(3)] for engine, (port, is_blood) in candidates.items()}
            warm['trials_ms'] = {engine: [] for engine in candidates}
            for i in range(cli.warm):
                lanes = list(candidates)
                for engine in (lanes if i % 2 == 0 else lanes[::-1]):
                    port, is_blood = candidates[engine]
                    warm['trials_ms'][engine].append(resident(port, url + '/dynamic', is_blood))
    finally:
        fixture.shutdown()
        fixture.server_close()
        thread.join(timeout=2)
    result = {'fixture': {'kind': 'local HTML + external CSS and JS served on loopback', 'fields': DYNAMIC_SPEC, 'expected': DYNAMIC_EXPECTED, 'added_delay_ms': 350},
              'machine': platform.platform(), 'chrome': subprocess.check_output(['google-chrome', '--version'], text=True).strip(), 'node': subprocess.check_output(['node', '--version'], text=True).strip(),
              'sha256': {k: hashlib.sha256(p.read_bytes()).hexdigest() for k, (p, _) in engines.items()},
              'cold': {'trials_ms': cold, 'summary_ms': {shape: {engine: numbers(values) for engine, values in by_engine.items()} for shape, by_engine in cold.items()}},
              'resident': {**warm, 'summary_ms': {engine: numbers(values) for engine, values in warm['trials_ms'].items()}}}
    cli.out.parent.mkdir(parents=True, exist_ok=True)
    cli.out.write_text(json.dumps(result, indent=2) + '\n')
    print(json.dumps({'cold': result['cold']['summary_ms'], 'resident': result['resident']['summary_ms']}, indent=2))


if __name__ == '__main__':
    main()
