import argparse
import json
import os
import pathlib
import struct
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

from fixture import Fixture


class Application(Fixture):
    def do_GET(self):
        path = urlsplit(self.path).path
        if path == '/':
            self.server.root_hits += 1
            return self.local('text/html', b'<title>Root proof</title><h1>Single fetch</h1>')
        if path == '/long':
            return self.local('text/html', b'<h1>'+b'A'*40000+b'</h1>')
        if path == '/long-render':
            return self.local('text/html', b'<script defer src="/long-render.js"></script>')
        if path == '/long-render.js':
            return self.local('text/javascript', b'document.body.innerHTML="<h1>"+"B".repeat(40000)+"</h1>"')
        if path == '/charset':
            return self.local('text/html; charset=windows-1252', b'<meta charset=windows-1252><h1>Caf\xe9</h1>')
        if path == '/late':
            return self.local('text/html', b'<h1>Calendar</h1><script>setTimeout(()=>{const el=document.createElement("p");el.id="ready";el.textContent="Loaded";document.body.append(el)},180)</script>')
        if path == '/write-local':
            return self.local('text/html', b'<h1>Context audit</h1><script>const el=document.createElement("p");el.id="result";el.textContent=localStorage.getItem("prior")||"Clean context";localStorage.setItem("prior","Prior context");document.body.append(el)</script>')
        if path in ('/cors-no','/cors-yes'):
            test_url=self.server.shared+('/cors-yes.txt' if path.endswith('yes') else '/cors-no.txt')
            return self.local('text/html', f'<h1 id="out">Waiting</h1><script>fetch({json.dumps(test_url)}).then(r=>r.text()).then(t=>{{out.textContent=t;out.dataset.ready=1}}).catch(()=>{{out.textContent="No CORS";out.dataset.ready=1}})</script>'.encode())
        if path == '/failed-assets':
            return self.local('text/html', b'<h1 id="out">Waiting</h1><script>Promise.allSettled(Array.from({length:10},(_,i)=>fetch("/unsupported?i="+i))).then(()=>{const s=document.createElement("script");s.src="/after-failures.js";document.body.append(s)})</script>')
        if path == '/unsupported':
            self.send_response_only(200)
            self.send_header('Content-Encoding','unsupported-fixture')
            self.send_header('Content-Length','0')
            self.end_headers()
            return
        if path == '/after-failures.js':
            return self.local('text/javascript',b'out.textContent="Resources recovered";out.dataset.ready=1')
        if path == '/extra-origin':
            return self.local('text/html', f'<h1 id="out">Waiting</h1><script src="{self.server.shared}/asset.js"></script>'.encode())
        if path == '/without-js':
            return self.local('text/html', b'<h1>Present immediately</h1><noscript><p>Without scripts</p></noscript>')
        return super().do_GET()

    def local(self, media, body):
        self.send_response_only(200)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Content-Type', media)
        self.end_headers()
        self.wfile.write(body)


class Asset(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        self.server.calls += 1
        if self.path in ('/cors-yes.txt','/cors-no.txt'):
            text=b'Allowed CORS'
            self.send_response_only(200)
            if self.path=='/cors-yes.txt':
                self.send_header('Access-Control-Allow-Origin','*')
            self.send_header('Content-Length',str(len(text)))
            self.send_header('Content-Type','text/plain')
            self.end_headers();self.wfile.write(text);return
        body = b'document.querySelector("#out").textContent="Extra asset loaded";'
        self.send_response_only(200)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Content-Type', 'text/javascript')
        self.end_headers()
        self.wfile.write(body)


def serve(handler):
    http = ThreadingHTTPServer(('127.0.0.1', 0), handler)
    threading.Thread(target=http.serve_forever, daemon=True).start()
    return http


def main():
    arg = argparse.ArgumentParser()
    arg.add_argument('--bin', type=pathlib.Path, default=pathlib.Path('./spindle'))
    arg.add_argument('--artifacts', type=pathlib.Path)
    args = arg.parse_args()
    app, assets = serve(Application), serve(Asset)
    assets.calls = 0
    app.root_hits = 0
    base = f'http://127.0.0.1:{app.server_port}'
    app.shared = f'http://127.0.0.1:{assets.server_port}'
    command = str(args.bin.resolve())
    def run(mode, *flags, stdin=None, code=0, env=None):
        p = subprocess.run([command, mode, '--allow-loopback', *flags], input=stdin, capture_output=True, text=True, timeout=32, env=env)
        if p.returncode != code:
            raise AssertionError((mode, p.returncode, code, p.stderr, p.stdout[:600]))
        return p
    def read(mode, *flags, **kwargs):
        return json.loads(run(mode, *flags, **kwargs).stdout)
    try:
        with tempfile.TemporaryDirectory() as d:
            root = args.artifacts or pathlib.Path(d)
            root.mkdir(parents=True, exist_ok=True)
            png, pdf, html = [root / name for name in ['capture.png','capture.pdf','rendered.html']]
            CSS = json.dumps({'stock': '#status', 'price': '#price'})
            result = read('compare', '--spec', CSS, '--screenshot', str(png), '--pdf', str(pdf), '--html-out', str(html), base+'/dynamic')
            assert result['changed_fields'] == ['price','stock'], result
            assert result['text_changed'] and not result['title_changed'], result
            assert result['static']['fields'] == {'stock':'Checking inventory','price':'Pending'}, result
            assert result['rendered']['snapshot']['fields'] == {'stock':'In stock','price':'24.00'}, result
            assert [target['text'] for target in result['added_links']] == ['View availability'], result
            assert result['rendered']['requests_served'] == 3 and result['rendered']['requests_blocked'] == 0, result
            assert result['rendered']['observed_at']<=result['rendered']['screenshot_at']<=result['rendered']['pdf_at'], result
            picture = png.read_bytes()
            assert picture[:8] == b'\x89PNG\r\n\x1a\n' and struct.unpack('>II',picture[16:24]) == (1280,800)
            assert pdf.read_bytes().startswith(b'%PDF-')
            assert 'View availability' in html.read_text()
            assert run('render', '--screenshot', str(png), base+'/dynamic', code=1).stderr.startswith('spindle: output already exists')
            print('PASS compare values, link delta and export signatures; existing file protected')
            if args.artifacts:
                (root/'capture-result.json').write_text(json.dumps(result,indent=2)+'\n')

            cold = read('render', '--timings', '--spec', CSS, base+'/dynamic')
            missing_cache = root / 'missing-cache'
            rejected = run('render', '--compile-cache', str(missing_cache), base+'/dynamic', code=1)
            assert 'compile cache directory' in rejected.stderr and not missing_cache.exists(), rejected.stderr
            cache = root / 'module-cache'
            cache.mkdir(mode=0o700)
            environment = {**os.environ, 'NODE_COMPILE_CACHE': str(cache), 'NODE_DISABLE_COMPILE_CACHE': '1'}
            uncached = read('render', '--timings', '--spec', CSS, base+'/dynamic', env={**environment, 'NODE_DISABLE_COMPILE_CACHE': ''})
            assert uncached['snapshot']['fields'] == {'stock': 'In stock', 'price': '24.00'}, uncached
            assert not list(cache.iterdir()), 'Node compile cache was enabled by ambient environment'
            cache_files = set()
            for _ in range(2):
                cached = read('render', '--compile-cache', str(cache), '--timings', '--spec', '{"status":"#result"}', base+'/write-local', env=environment)
                assert cached['snapshot']['fields'] == {'status': 'Clean context'}, cached
                files = {p.relative_to(cache) for p in cache.rglob('*') if p.is_file()}
                assert files and cache_files <= files, 'Node did not populate or preserve the opt-in compile cache'
                cache_files = files
            assert 'timings_ms' not in result['rendered'], result
            phase_names = {'capture_setup', 'chromium_launch', 'document_fetch', 'document_serialization', 'go_to_snapshot', 'navigation_and_ready', 'node_before_helper', 'sandbox_probe', 'startup_after_job_received'}
            compare_timed = read('compare', '--timings', '--spec', CSS, base+'/dynamic')['rendered']
            for timed in (cold, compare_timed):
                phases = timed['timings_ms']
                assert set(phases) == phase_names and all(v >= 0 for v in phases.values()), phases
                for chain in (('node_before_helper', 'chromium_launch', 'sandbox_probe'),
                              ('document_fetch', 'startup_after_job_received', 'capture_setup', 'navigation_and_ready', 'document_serialization')):
                    assert sum(phases[k] for k in chain) <= phases['go_to_snapshot'] + 5, phases
            print('PASS timing report is opt-in; persistent module compilation does not persist browser storage')

            for i, target in enumerate((base, base + '/x/..', base + "/?q='z'", base + '/#fragment'), start=1):
                root_result=read('compare',target)
                assert root_result['static']['title'] == 'Root proof' and app.root_hits==i, (root_result,app.root_hits)
                assert not root_result['title_changed'] and not root_result['text_changed'] and not root_result['changed_fields'], root_result
            print('PASS normalized root is fetched only once during comparison')

            ready = read('render', '--ready', '#ready', '--spec', json.dumps({'state':'#ready'}), base+'/late')
            assert ready['snapshot']['fields'] == {'state':'Loaded'}, ready
            failed = run('render', '--ready', '#never-matches', '--timeout', '2s', base+'/late', code=1)
            assert 'timed out' in failed.stderr.lower() or 'deadline' in failed.stderr.lower() or 'timeout' in failed.stderr.lower(), failed.stderr
            print('PASS readiness selector and timeout')

            nojs = read('compare', base+'/without-js')
            assert 'Without scripts' in nojs['static']['text'], nojs
            assert 'Without scripts' not in nojs['rendered']['snapshot']['text'], nojs
            print('PASS noscript belongs only to the static view')
            encoded=run('html',base+'/charset').stdout
            assert 'Café' in encoded and 'charset="utf-8"' in encoded and 'windows-1252' not in encoded, encoded
            print('PASS serialised HTML rewrites its charset to match UTF-8')

            without = read('render', '--spec', json.dumps({'result':'#out'}), base+'/extra-origin')
            assert without['snapshot']['fields'] == {'result':'Waiting'} and assets.calls==0, without
            allowed = read('render', '--spec', json.dumps({'result':'#out'}), '--resource-origin', app.shared, base+'/extra-origin')
            assert allowed['snapshot']['fields'] == {'result':'Extra asset loaded'} and assets.calls==1, allowed
            print('PASS no third-party request by default; explicitly allowed resource works')
            for path,want in (('/cors-no','No CORS'),('/cors-yes','Allowed CORS')):
                test=read('render','--spec',json.dumps({'result':'#out'}),'--ready','#out[data-ready]','--resource-origin',app.shared,base+path)
                assert test['snapshot']['fields']=={'result':want},test
            print('PASS approved resource origins retain upstream CORS checks')
            failed_assets=read('render','--spec',json.dumps({'result':'#out'}),'--ready','#out[data-ready]',base+'/failed-assets')
            assert failed_assets['snapshot']['fields']=={'result':'Resources recovered'},failed_assets
            assert failed_assets['requests_blocked']>=10,failed_assets
            print('PASS failed resources do not spend unread capture budget')

            corpus = [base+'/dynamic', base+'/small/3', base+'/missing', base+'/small/2']
            batch = run('extract','--input','-','--workers','4','--spec','{"headline":"h1"}',stdin='\n'.join(corpus),code=1)
            rows = [json.loads(x) for x in batch.stdout.splitlines()]
            assert [x['url'] for x in rows] == corpus, rows
            assert [r.get('data',{}).get('headline') for r in rows] == ['Receiving desk','Field guide 3',None,'Field guide 2'], rows
            assert rows[2]['error']=='HTTP 404', rows
            print('PASS ordered batch results retain failures')

            corpus = [base+'/small/1', base+'/write-local', base+'/write-local', base+'/small/4']
            spec = json.dumps({'value':'#result, .price'})
            smart = run('smart', '--input','-', '--spec',spec,'--require','value',stdin='\n'.join(corpus))
            rows = [json.loads(x) for x in smart.stdout.splitlines()]
            assert [r['mode'] for r in rows] == ['static','rendered','rendered','static'], rows
            assert [r['fields']['value'] for r in rows] == ['14.00','Clean context','Clean context','17.00'], rows
            assert rows[1]['fallback_for']==['value'] and rows[2]['fallback_for']==['value'], rows
            unsolved = run('smart','--spec','{"result":"#never-matches"}','--require','result',base+'/small/3',code=1)
            assert json.loads(unsolved.stdout)['missing'] == ['result'], unsolved.stdout
            print('PASS smart escalation, isolated warm contexts and unresolved-field status')
            truncation=run('smart','--input','-','--require','value','--spec','{"value":"h1"}',stdin=base+'/long\n'+base+'/long-render',code=1)
            incomplete=[json.loads(x) for x in truncation.stdout.splitlines()]
            assert [r['mode'] for r in incomplete]==['static','rendered'], incomplete
            for item in incomplete:
                assert item['fields_truncated']==['value'] and item['required_truncated']==['value'] and len(item['fields']['value'])==32768 and 'error' in item
            print('PASS truncated required fields are reported in both modes')
            recovery=run('smart','--input','-','--require','value','--spec','{"value":"#result"}','--ready','#result','--render-timeout','2s',stdin=base+'/late\n'+base+'/write-local',code=1)
            resumed=[json.loads(x) for x in recovery.stdout.splitlines()]
            assert resumed[0]['mode']=='render-failed' and resumed[1]['mode']=='rendered' and resumed[1]['fields']=={'value':'Clean context'}, resumed
            print('PASS a timed-out warm capture is followed by a successful one')
    finally:
        for s in (app,assets):
            s.shutdown()
            s.server_close()


if __name__=='__main__':
    main()
