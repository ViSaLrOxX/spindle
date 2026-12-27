import argparse
import contextlib
import http.client
import json
import pathlib
import platform
import signal
import socket
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def process_tree(root):
    observed, stack = set(), [root]
    while stack:
        pid = stack.pop()
        for path in pathlib.Path(f'/proc/{pid}/task').glob('*/children'):
            with contextlib.suppress(OSError, ValueError):
                for child in map(int, path.read_text().split()):
                    if child not in observed:
                        observed.add(child)
                        stack.append(child)
    return observed


def live(pid):
    with contextlib.suppress(OSError, IndexError):
        return pathlib.Path(f'/proc/{pid}/stat').read_text().rsplit(')', 1)[1].split()[0] != 'Z'
    return False


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--bin', type=pathlib.Path, default=pathlib.Path('./spindle'))
    args = p.parse_args()
    if platform.system() != 'Linux':
        p.error('this process-accounting fixture uses Linux /proc')
    binary = str(args.bin.resolve())
    started = threading.Event()

    class Fixture(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            started.set()
            if self.path == '/slow':
                time.sleep(.55)
            body = b'<!doctype html><title>Good</title><h1>Working</h1>'
            self.send_response(200)
            self.send_header('Content-Type', 'text/html')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            with contextlib.suppress(BrokenPipeError, ConnectionResetError):
                self.wfile.write(body)

    origin = ThreadingHTTPServer(('127.0.0.1', 0), Fixture)
    threading.Thread(target=origin.serve_forever, daemon=True).start()
    url = f'http://127.0.0.1:{origin.server_port}'
    try:
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]
        service = subprocess.Popen([binary, 'serve', '--allow-loopback', '--port', str(port)], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        results = []
        try:
            for _ in range(30):
                try:
                    with socket.create_connection(('127.0.0.1', port), .1):
                        break
                except OSError:
                    time.sleep(.04)
            def extract():
                c = http.client.HTTPConnection('127.0.0.1', port, timeout=3)
                try:
                    c.request('POST', '/v1/extract', json.dumps({'url': url+'/slow','spec': {'h':'h1'}}), {'Content-Type':'application/json'})
                    response = c.getresponse()
                    results.append((response.status,json.loads(response.read())))
                finally:
                    c.close()
            request = threading.Thread(target=extract)
            request.start()
            assert started.wait(2), 'service never started the fixture request'
            service.terminate()
            request.join(timeout=3)
            assert results == [(200, {'h':'Working'})], results
            assert service.wait(timeout=4) == 0
            print('PASS service interruption lets an in-flight request finish')
        finally:
            if service.poll() is None:
                service.kill()
            service.communicate(timeout=5)

        for mode in ('timeout','interrupt'):
            process = subprocess.Popen([binary,'render','--allow-loopback','--ready','#never','--timeout','2s' if mode=='timeout' else '20s',url], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            tracked = set()
            started_at = time.monotonic()
            try:
                while process.poll() is None:
                    tracked.update(process_tree(process.pid))
                    elapsed = time.monotonic()-started_at
                    if mode=='interrupt' and elapsed>.9 and len(tracked)>2:
                        process.send_signal(signal.SIGTERM)
                        break
                    assert elapsed<6, 'renderer did not start or abort promptly'
                    time.sleep(.025)
                _, stderr = process.communicate(timeout=10)
                for _ in range(10):
                    if not any(live(pid) for pid in tracked):
                        break
                    time.sleep(.1)
                escaped={pid for pid in tracked if live(pid)}
                assert len(tracked)>=2 and process.returncode!=0 and not escaped, (mode,process.returncode,tracked,escaped,stderr)
                print(f'PASS renderer {mode} leaves no live owned processes ({len(tracked)} observed)')
            finally:
                if process.poll() is None:
                    process.kill()
                    process.communicate(timeout=5)
    finally:
        origin.shutdown()
        origin.server_close()


if __name__=='__main__':
    main()
