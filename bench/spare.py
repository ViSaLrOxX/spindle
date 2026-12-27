import argparse
import hashlib
import json
import pathlib
import threading
import time

from compare import numbers, pss
from fixture import server
from javascript import resident
from resident import serving


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--bin', type=pathlib.Path, required=True)
    parser.add_argument('--out', type=pathlib.Path, required=True)
    parser.add_argument('--requests', type=int, default=36)
    args = parser.parse_args()
    fixture = server()
    thread = threading.Thread(target=fixture.serve_forever, daemon=True)
    thread.start()
    base = f'http://127.0.0.1:{fixture.server_port}/dynamic'
    helper = pathlib.Path(__file__).resolve().parents[1] / 'browser'
    report = {'helper_sha256': {name: hashlib.sha256((helper / name).read_bytes()).hexdigest() for name in ('render.mjs', 'spare.mjs')}, 'binary_sha256': hashlib.sha256(args.bin.read_bytes()).hexdigest(), 'cold_prime_ms': {}, 'idle_pss_mib': {}, 'scenarios': {}, 'method': 'ABBA isolated service runs; one request at a time; 0/75/200 ms minimum idle gap after a response; all fields checked'}
    try:
        for key, enabled in [('baseline', False), ('spare', True), ('spare', True), ('baseline', False)]:
            with serving(args.bin.resolve(), spare=enabled) as (port, proc):
                report['cold_prime_ms'].setdefault(key, []).append([resident(port, base) for _ in range(4)])
                for pause in (0, 75, 200):
                    scenario = report['scenarios'].setdefault(str(pause), {'trials_ms': {}})
                    values = scenario['trials_ms'].setdefault(key, [])
                    mark = None
                    for _ in range(args.requests // 2):
                        if mark is not None:
                            time.sleep(max(0, (pause / 1000) - (time.monotonic() - mark)))
                        values.append(resident(port, base))
                        mark = time.monotonic()
                time.sleep(.25)
                report['idle_pss_mib'].setdefault(key, []).append(pss(proc.pid) / 1024)
        for scenario in report['scenarios'].values():
            scenario['summary_ms'] = {key: numbers(rows) for key, rows in scenario['trials_ms'].items()}
    finally:
        fixture.shutdown()
        fixture.server_close()
        thread.join(timeout=2)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps({'idle_pss_mib': report['idle_pss_mib'], 'scenarios': {k:v['summary_ms'] for k,v in report['scenarios'].items()}}, indent=2))


if __name__ == '__main__':
    main()
