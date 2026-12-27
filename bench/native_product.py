import argparse, json, os, pathlib, statistics, subprocess, sys, threading, time
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from native_lab import Pages, squash
from http.server import ThreadingHTTPServer

def run(command, pick, env):
    start = time.perf_counter()
    try:
        reply = subprocess.run(command, capture_output=True, timeout=30, env=env)
        took = 1000 * (time.perf_counter() - start)
        body = json.loads(reply.stdout) if reply.returncode == 0 else None
        return body, took
    except (subprocess.TimeoutExpired, ValueError):
        return None, 1000 * (time.perf_counter() - start)

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--spindle', type=pathlib.Path, required=True)
    ap.add_argument('--blood', type=pathlib.Path, required=True)
    ap.add_argument('--out', type=pathlib.Path, required=True)
    ap.add_argument('--runs', type=int, default=2)
    ap.add_argument('--reference-runs', type=int, default=2)
    args = ap.parse_args()
    lab = pathlib.Path(__file__).resolve().parent.parent / 'lab-native'
    site = ThreadingHTTPServer(('127.0.0.1', 0), Pages)
    threading.Thread(target=site.serve_forever, daemon=True).start()
    env = {**os.environ, 'SPINDLE_RENDER_SCRIPT': str(pathlib.Path(args.spindle).resolve().parent / 'browser' / 'render.mjs')}
    pages = {}
    try:
        for name, wanted in sorted(json.loads((lab / 'pages' / 'specs.json').read_text()).items()):
            origin = f'http://127.0.0.1:{site.server_port}'
            url = f'{origin}/pages/{name}.html'
            spec = json.dumps(wanted)
            truth, _ = run([str(args.spindle), 'render', '--allow-loopback', '--resource-origin', origin, '--spec', spec, url], None, env)
            reference = truth['snapshot']['fields'] if truth else None
            stable = bool(truth)
            if args.reference_runs > 1:
                second, _ = run([str(args.spindle), 'render', '--allow-loopback', '--resource-origin', origin, '--spec', spec, url], None, env)
                stable = bool(truth and second) and squash(reference) == squash(second['snapshot']['fields'])
            native = []
            for _ in range(args.runs):
                body, took = run([str(args.spindle), 'render', '--native', '--allow-loopback', '--spec', spec, url], None, env)
                native.append((body, took))
            blood, blood_ms = run([str(args.blood), 'extract', '--spec', spec, url], None, env)
            fastest = min(t for _, t in native)
            answers = [b for b, _ in native if b]
            lane = 'native' if any(b and b.get('browser') == 'native' for b in answers) else 'browser'
            correct = all(b and squash(b['snapshot']['fields']) == squash(reference) for b in answers) if reference else None
            ours = squash(answers[0]['snapshot']['fields']) if answers else None
            theirs = squash(blood) if blood else None
            suspect = bool(stable and ours and theirs and ours == theirs and ours != squash(reference))
            pages[name] = {
                'lane': lane,
                'correct': (correct if stable else None) if not suspect else None,
                'reference_suspect': suspect,
                'stable': stable,
                'ms': round(fastest, 2),
                'blood_ms': round(blood_ms, 2),
                'blood_correct': (theirs == squash(reference) if (theirs and reference) else None) if stable else None,
            }
            print(f"{name:20} {lane:8} {pages[name]['ms']:8.1f} ms  blood {pages[name]['blood_ms']:6.1f} ms  correct={correct}", flush=True)
    finally:
        site.shutdown()
        site.server_close()
    native_pages = [p for p in pages.values() if p['lane'] == 'native']
    browser_pages = [p for p in pages.values() if p['lane'] == 'browser']
    report = {
        'pages': len(pages),
        'native_lane': len(native_pages),
        'browser_lane': len(browser_pages),
        'native_ms_median': round(statistics.median([p['ms'] for p in native_pages]), 2) if native_pages else None,
        'browser_ms_median': round(statistics.median([p['ms'] for p in browser_pages]), 2) if browser_pages else None,
        'mixed_ms_median': round(statistics.median([p['ms'] for p in pages.values()]), 2),
        'mixed_ms_mean': round(statistics.mean([p['ms'] for p in pages.values()]), 2),
        'blood_ms_median': round(statistics.median([p['blood_ms'] for p in pages.values()]), 2),
        'correct_native': sum(1 for p in pages.values() if p['lane'] == 'native' and p['correct']),
        'correct_browser': sum(1 for p in pages.values() if p['lane'] == 'browser' and p['correct']),
        'wrong': sum(1 for p in pages.values() if p['correct'] is False),
        'unstable_reference': sum(1 for p in pages.values() if not p['stable']),
        'reference_suspect': sum(1 for p in pages.values() if p['reference_suspect']),
        'detail': pages,
    }
    args.out.write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps({k: v for k, v in report.items() if k != 'detail'}, indent=2))

main()
