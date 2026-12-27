import argparse
import contextlib
import hashlib
import http.client
import json
import os
import pathlib
import platform
import socket
import statistics
import subprocess
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlsplit

from fixture import expected, server

SPEC = {'heading': 'main .entry > h1', 'status': '#status', 'price': '.price', 'code': '[data-key=code]'}
DYNAMIC_SPEC = {'heading': 'h1', 'status': '#status', 'price': '#price'}
DYNAMIC_EXPECTED = {'heading': 'Receiving desk', 'status': 'In stock', 'price': '24.00'}


def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def await_listener(process, port):
    limit = time.monotonic() + 10
    while time.monotonic() < limit and process.poll() is None:
        try:
            with socket.create_connection(('127.0.0.1', port), .1):
                return
        except OSError:
            time.sleep(.025)
    raise RuntimeError(f'server did not start: {process.args}')


def numbers(seq):
    seq = sorted(seq)
    return {'min': seq[0], 'p50': statistics.median(seq), 'p95': seq[round((len(seq)-1)*.95)], 'max': seq[-1]}


def pss(pid):
    stack, seen, total = [pid], set(), 0
    while stack:
        p = stack.pop()
        if p in seen:
            continue
        seen.add(p)
        try:
            proc = pathlib.Path(f'/proc/{p}')
            for line in (proc / 'smaps_rollup').read_text().splitlines():
                if line.startswith('Pss:'):
                    total += int(line.split()[1]); break
            for cf in (proc / 'task').glob('*/children'):
                try:
                    stack.extend(int(child) for child in cf.read_text().split())
                except (OSError, ValueError):
                    continue
        except OSError:
            continue
    return total


def client_run(port, base, kind, ids, engine):
    results = []
    c = http.client.HTTPConnection('127.0.0.1', port, timeout=30)
    try:
        for index in ids:
            payload = {'url': f'{base}/{kind}/{index}', 'spec': SPEC}
            if engine == 'blood':
                payload.update(javascript=False, wait_until='load')
            body = json.dumps(payload)
            t = time.perf_counter()
            c.request('POST', '/v1/extract', body=body, headers={'Content-Type': 'application/json'})
            response = c.getresponse()
            data = response.read()
            elapsed = (time.perf_counter()-t)*1000
            if response.status != 200 or json.loads(data) != expected(index):
                raise RuntimeError(f'{engine} wrong result on {kind}/{index}: {response.status} {data[:200]!r}')
            results.append(elapsed)
    finally:
        c.close()
    return results


def batch(port, base, kind, n, concurrency, engine, process, memory=False):
    stop = threading.Event()
    samples = []
    def memory_sample():
        while not stop.wait(.012):
            samples.append(pss(process.pid))
    sampler = threading.Thread(target=memory_sample, daemon=True)
    if memory:
        samples.append(pss(process.pid))
        sampler.start()
    try:
        with ThreadPoolExecutor(max_workers=concurrency) as clients:
            start = time.perf_counter()
            data = [clients.submit(client_run, port, base, kind, range(i, n, concurrency), engine) for i in range(concurrency)]
            latencies = [ms for lane in data for ms in lane.result()]
            wall = time.perf_counter()-start
    finally:
        stop.set()
        if memory:
            sampler.join()
    return {'requests': len(latencies), 'seconds': wall, 'pages_per_s': n/wall, 'latency_ms': numbers(latencies), 'sampled_peak_pss_mib': max(samples)/1024 if samples else None}


def warmup(port, base, kind, concurrency, engine, process):
    return batch(port, base, kind, concurrency * 8, concurrency, engine, process)


def dynamic(path, base, engine):
    spec = json.dumps(DYNAMIC_SPEC, separators=(',', ':'))
    target = base+'/dynamic'
    if engine == 'spindle':
        cmd = [str(path), 'render', '--allow-loopback', '--spec', spec, target]
    else:
        cmd = [str(path), 'extract', '--wait-until', 'load', '--spec', spec, target]
    start = time.perf_counter()
    p = subprocess.run(cmd, capture_output=True, check=True, timeout=35)
    ms = (time.perf_counter()-start)*1000
    values = json.loads(p.stdout)
    if engine == 'spindle':
        values = values['snapshot']['fields']
    if values != DYNAMIC_EXPECTED:
        raise RuntimeError(f'{engine} wrong dynamic result: {values}')
    return ms


@contextlib.contextmanager
def service(path, engine, concurrency, blood_max_pages):
    port = free_port()
    args = [str(path), 'serve', '--port', str(port), '--workers', str(concurrency)]
    args += ['--allow-loopback'] if engine == 'spindle' else ['--allow-private-networks']
    if engine == 'blood' and blood_max_pages:
        args.extend(['--max-pages', str(blood_max_pages)])
    with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as log:
        proc = subprocess.Popen(args, stdout=out, stderr=log)
        try:
            await_listener(proc, port)
            yield port, proc
        except Exception:
            log.seek(max(0, log.tell()-4096))
            print(f'{engine} log tail: {log.read().decode(errors="replace")}', flush=True)
            raise
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)


def summary(rows):
    output = {}
    for kind, by_engine in rows.items():
        output[kind] = {}
        for engine, values in by_engine.items():
            output[kind][engine] = {
                'pages_per_s': numbers([v['pages_per_s'] for v in values]),
                'p95_ms_across_trials': numbers([v['latency_ms']['p95'] for v in values]),
            }
    return output


def binary_info(path):
    h = hashlib.sha256()
    with path.open('rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return {'bytes': path.stat().st_size, 'sha256': h.hexdigest(), 'version': subprocess.check_output([path, '--version'], text=True).strip()}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--spindle', type=pathlib.Path, required=True)
    ap.add_argument('--blood', type=pathlib.Path, required=True)
    ap.add_argument('--requests', type=int, default=480)
    ap.add_argument('--trials', type=int, default=7)
    ap.add_argument('--concurrency', type=int, default=8)
    ap.add_argument('--blood-max-pages',type=int,default=0,help='0 keeps the Blood release default')
    ap.add_argument('--out', type=pathlib.Path, required=True)
    ap.add_argument('--no-dynamic', action='store_true')
    args = ap.parse_args()
    if not 1 <= args.concurrency <= 32 or not 32 <= args.requests <= 960 or not 3 <= args.trials <= 30 or args.blood_max_pages < 0:
        ap.error('bad bench size')
    paths = {'blood': args.blood.resolve(), 'spindle': args.spindle.resolve()}
    rows, memory, cold = {}, {}, {k: [] for k in paths}
    origin = server()
    thread = threading.Thread(target=origin.serve_forever, daemon=True)
    thread.start()
    base = f'http://127.0.0.1:{origin.server_port}'
    try:
        with contextlib.ExitStack() as stack:
            running = {engine: stack.enter_context(service(path, engine, args.concurrency, args.blood_max_pages)) for engine, path in paths.items()}
            for kind in ('small', 'expanded'):
                rows[kind] = {engine: [] for engine in paths}
                memory[kind] = {}
                for engine, (port, proc) in running.items():
                    warmup(port, base, kind, args.concurrency, engine, proc)
                for j in range(args.trials):
                    for engine in ('blood', 'spindle') if j % 2 == 0 else ('spindle', 'blood'):
                        port, proc = running[engine]
                        val = batch(port, base, kind, args.requests, args.concurrency, engine, proc)
                        rows[kind][engine].append(val)
                        print(f"{kind:8} {engine:7} trial {j+1}: {val['pages_per_s']:.1f} pages/s", flush=True)
                if platform.system() == 'Linux':
                    for engine, (port, proc) in running.items():
                        val = batch(port, base, kind, args.requests, args.concurrency, engine, proc, memory=True)
                        memory[kind][engine] = val['sampled_peak_pss_mib']
        if not args.no_dynamic:
            for j in range(args.trials):
                for engine in ('blood', 'spindle') if j % 2 == 0 else ('spindle', 'blood'):
                    ms = dynamic(paths[engine], base, engine)
                    cold[engine].append(ms)
                    print(f'dynamic  {engine:7} trial {j+1}: {ms:.1f} ms', flush=True)
    finally:
        origin.shutdown()
        origin.server_close()
    report = {
        'system': {'platform': platform.platform(), 'cpu_count_visible': os.cpu_count(), 'affinity_cpu_count': len(os.sched_getaffinity(0)) if hasattr(os,'sched_getaffinity') else None, 'python': platform.python_version()},
        'binaries': {engine: binary_info(p) for engine,p in paths.items()},
        'concurrency': args.concurrency, 'blood_max_pages_override': args.blood_max_pages or None, 'requests_per_trial': args.requests, 'trials': args.trials,
        'fixture_bytes': {kind: len(origin.RequestHandlerClass.pages[kind, 0]) for kind in rows},
        'steady_static_trials': rows, 'steady_static_summary': summary(rows), 'separate_static_peak_pss_mib': memory,
        'cold_dynamic_trials_ms': cold, 'cold_dynamic_summary_ms': {engine: numbers(v) if v else {} for engine,v in cold.items()},
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps({'static': report['steady_static_summary'], 'peak_pss': memory, 'cold_dynamic': report['cold_dynamic_summary_ms']}, indent=2))


if __name__ == '__main__':
    main()
