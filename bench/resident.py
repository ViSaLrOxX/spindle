import argparse
import contextlib
import http.client
import json
import os
import pathlib
import socket
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from compare import await_listener, free_port


def request(port, path, payload, headers=None):
    headers = {'Content-Type': 'application/json', **(headers or {})}
    connection = http.client.HTTPConnection('127.0.0.1', port, timeout=12)
    try:
        connection.request('POST', path, json.dumps(payload), headers)
        response = connection.getresponse()
        return response.status, json.loads(response.read())
    finally:
        connection.close()


@contextlib.contextmanager
def serving(binary, render=True, timeout='8s', spare=False):
    port = free_port()
    command = [str(binary), 'serve', '--port', str(port), '--allow-loopback', '--timeout', timeout]
    if render:
        command.append('--render')
    if spare:
        command.append('--render-spare')
    with tempfile.TemporaryFile() as log:
        process = subprocess.Popen(command, stderr=log)
        try:
            await_listener(process, port)
            yield port, process
        except Exception:
            log.seek(0)
            print(log.read().decode(errors='replace'))
            raise
        finally:
            if process.poll() is None:
                process.terminate()
            try:
                assert process.wait(timeout=9) == 0
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=3)
                raise


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument('--bin', type=pathlib.Path, default=pathlib.Path('./spindle'))
    cli.add_argument('--spare', action='store_true')
    cli.add_argument('--verify-expiry', action='store_true')
    args = cli.parse_args()
    if args.verify_expiry and not args.spare:
        cli.error('--verify-expiry requires --spare')
    reached, release = threading.Event(), threading.Event()

    class Fixture(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            if self.path == '/held':
                reached.set()
                release.wait(6)
            body = b'<title>Spindle fixture</title><h1>Static</h1><script>const h=document.querySelector("h1");h.textContent=localStorage.getItem("prior")?"Leaked":"Rendered";localStorage.setItem("prior","yes");h.dataset.ready="yes";const marker=document.createElement("span");marker.id="marker";marker.style.display="none";document.body.append(marker)</script>'
            self.send_response(200)
            self.send_header('Content-Type', 'text/html; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            with contextlib.suppress(BrokenPipeError, ConnectionResetError):
                self.wfile.write(body)

    fixture = ThreadingHTTPServer(('127.0.0.1', 0), Fixture)
    thread = threading.Thread(target=fixture.serve_forever, daemon=True)
    thread.start()
    base = f'http://127.0.0.1:{fixture.server_port}'
    path = '/v1/render-extract'
    spec = {'title': 'title', 'heading': 'h1'}
    payload = {'url': base + '/', 'spec': spec, 'ready': 'h1[data-ready]'}
    expected = (200, {'title': 'Spindle fixture', 'heading': 'Rendered'})
    try:
        with serving(args.bin.resolve(), render=False) as (port, _):
            assert request(port, path, payload)[0] == 404
        print('PASS render endpoint is opt-in')
        with serving(args.bin.resolve(), timeout='2s', spare=args.spare) as (port, process):
            assert request(port, path, payload, {'Origin': 'https://example.invalid'})[0] == 403
            assert request(port, path, {**payload, 'screenshot': '/tmp/test.png'})[0] == 400
            assert request(port, path, {**payload, 'ready': 'x' * 257})[0] == 400
            assert request(port, path, payload) == expected
            assert request(port, path, payload) == expected
            assert request(port, path, {**payload, 'ready': '#marker', 'ready_state': 'attached'}) == expected
            assert request(port, path, {**payload, 'ready_state': 'hidden'})[0] == 400
            print('PASS sandboxed Chromium executes JS with fresh storage and a readiness match on each request')
            result = []
            pending = threading.Thread(target=lambda: result.append(request(port, path, {**payload, 'url': base + '/held'})))
            pending.start()
            try:
                assert reached.wait(1.5)
                assert request(port, path, payload)[0] == 503
                assert request(port, '/v1/extract', {'url': base + '/', 'spec': spec}) == (200, {'title': 'Spindle fixture', 'heading': 'Static'})
            finally:
                release.set()
                pending.join(timeout=5)
            assert result == [expected], result
            overtime, _ = request(port, path, {**payload, 'ready': '#never'})
            assert overtime == 504, overtime
            assert request(port, path, {**payload, 'ready': '#never'})[0] == 504
            assert request(port, path, payload) == expected
            print('PASS a busy render returns 503 without blocking static work; readiness timeout returns 504 and recovers')
            reached.clear()
            release.clear()
            target = {**payload, 'url': base + '/held'}
            body = json.dumps(target).encode()
            with socket.create_connection(('127.0.0.1', port), 2) as peer:
                peer.sendall((f'POST {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {len(body)}\r\n\r\n').encode() + body)
                assert reached.wait(1.5)
                peer.shutdown(socket.SHUT_RDWR)
            try:
                deadline = time.monotonic() + 2
                while True:
                    reply = request(port, path, payload)
                    if reply[0] != 503 or time.monotonic() >= deadline:
                        break
                    time.sleep(.025)
                assert reply == expected, reply
            finally:
                release.set()
            print('PASS client disconnect frees a held origin fetch without contaminating the next result')
            if args.verify_expiry:
                time.sleep(31)
                assert request(port, path, payload) == expected
                assert request(port, path, payload) == expected
                print('PASS isolated, scripted rendering still works after the parked context expires')
            if os.name == 'posix' and pathlib.Path('/proc/self').exists():
                from lifecycle import live, process_tree
                owned = process_tree(process.pid)
                assert len(owned) > 2, owned
                process.terminate()
                assert process.wait(timeout=8) == 0
                assert not any(map(live, owned)), owned
                print('PASS service shutdown reaps the observed browser descendants')
    finally:
        fixture.shutdown()
        fixture.server_close()
        thread.join(timeout=2)


if __name__ == '__main__':
    main()
