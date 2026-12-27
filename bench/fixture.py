from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import socket
from urllib.parse import urlsplit


def expected(page):
    return {"heading": f"Field guide {page}", "status": "In stock", "price": f"{13 + page % 71}.00", "code": f"S-{page:04d}"}


def make_page(page, expanded=False):
    out = expected(page)
    n = 52 if expanded else 7
    cards = "".join(f'<section class="card" data-card="{k}"><h2>Part {k}</h2><p><a href="/manual/{k}">Read the manual</a> for this replacement part and find compatible parts for the current configuration.</p><p>Use the installation guide to find the right size, finish and model number.</p></section>' for k in range(n))
    return ('<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Field guide</title></head><body>'
            f'<main><article class="entry"><h1>{out["heading"]}</h1><p id="status">{out["status"]}</p><p class="price">{out["price"]}</p><span data-key="code">{out["code"]}</span></article>{cards}</main></body></html>').encode()


DYNAMIC = b'''<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Depot 17</title><link rel="stylesheet" href="/fixture.css"><script defer src="/fixture.js"></script></head>
<body><main><span class="eyebrow">DEPOT 17 / FIELD INVENTORY</span><h1>Receiving desk</h1><p class="lead">A preview that starts as server HTML and fills in with an inventory update.</p><section class="card"><span class="label">SIGNAL LAMP</span><strong id="status">Checking inventory</strong><span id="price">Pending</span><a href="/manual">Read the manual</a></section></main></body></html>'''
CSS = b'''*{box-sizing:border-box}body{margin:0;background:#f2efe7;color:#1b281e;font:18px/1.5 system-ui}main{margin:72px auto;max-width:720px;padding:24px}.eyebrow,.label{font-family:monospace;font-size:14px;letter-spacing:2px;font-weight:bold;color:#315a43}h1{font-size:58px;line-height:1.1;letter-spacing:-2px;margin:17px 0}.lead{margin:0 0 38px;color:#3e5946}.card{display:grid;grid-template-columns:1fr 1fr;gap:14px 30px;background:white;border-top:5px solid #35634b;border-radius:6px;padding:24px 28px;box-shadow:0 10px 24px #20322716}.label{grid-column:1/-1}strong{font-size:28px}#price{text-align:right;font-size:24px;font-weight:700}a{color:#265039}'''
JS = b'''const status = document.querySelector('#status');
status.textContent = 'In stock';
document.querySelector('#price').textContent = '24.00';
const details = document.createElement('a');
details.href = '/availability'; details.textContent = 'View availability';
document.querySelector('.card').append(details);
status.dataset.ready = 'true';'''


class Fixture(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    pages = {(kind, i): make_page(i, kind == 'expanded') for kind in ('small', 'expanded') for i in range(960)}

    def setup(self):
        self.request.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        super().setup()

    def log_message(self, *_):
        pass

    def do_GET(self):
        path = urlsplit(self.path).path
        status = 200
        media = 'text/html; charset=utf-8'
        if path == '/dynamic':
            body = DYNAMIC
        elif path == '/fixture.css':
            media, body = 'text/css', CSS
        elif path == '/fixture.js':
            media, body = 'text/javascript', JS
        else:
            try:
                kind, key = path.strip('/').split('/')
                body = self.pages[kind, int(key)]
            except (KeyError, ValueError):
                status, media, body = 404, 'text/plain', b'not found'
        self.send_response_only(status)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Content-Type', media)
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body)


def server(port=0):
    s = ThreadingHTTPServer(('127.0.0.1', port), Fixture)
    s.request_queue_size = 64
    return s


if __name__ == '__main__':
    import argparse
    p = argparse.ArgumentParser()
    p.add_argument('--port', type=int, default=8090)
    s = server(p.parse_args().port)
    print(f'Fixture: http://127.0.0.1:{s.server_port}/dynamic', flush=True)
    s.serve_forever()
