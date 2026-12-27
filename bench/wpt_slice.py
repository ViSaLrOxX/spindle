import argparse
import hashlib
import html.parser
import json
import pathlib
import subprocess
import threading
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlsplit

PIN = '38815ba225aac5315b7a87d3f9e300f48053e2e7'
RAW = f'https://raw.githubusercontent.com/web-platform-tests/wpt/{PIN}/'
DIRECTORY = 'dom/nodes'
LIST = f'https://api.github.com/repos/web-platform-tests/wpt/contents/{DIRECTORY}?ref={PIN}'
HARNESS = '/resources/testharness.js'
REPORT = '/resources/testharnessreport.js'
SPEC = '{"report":"#spindle-wpt-result"}'
COLLECT = b'''\nadd_completion_callback((tests, status) => {
  const result = document.createElement('pre');
  result.id = 'spindle-wpt-result';
  result.style.visibility = 'visible';
  result.style.display = 'block';
  result.textContent = JSON.stringify({status:status.status,total:tests.length,passed:tests.filter(t=>t.status===0).length});
  (document.body || document.documentElement).appendChild(result);
});\n'''


class Resources(html.parser.HTMLParser):
    def __init__(self):
        super().__init__()
        self.resources = set()

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag in ('script','iframe','object','embed','link','img','source','video','audio'):
            for attr in ('src','href','data','srcset'):
                if attrs.get(attr):
                    self.resources.add(attrs[attr])


def fetch(url):
    request = urllib.request.Request(url, headers={'User-Agent':'Spindle-compatibility-fixture'})
    with urllib.request.urlopen(request, timeout=15) as reply:
        result = reply.read(2_000_001)
    if len(result)>2_000_000:
        raise ValueError('too large')
    return result


def get_corpus():
    candidates = []
    skipped = []
    for e in json.loads(fetch(LIST)):
        name=e['name']
        if e['type']=='file' and name.startswith('Element-') and name.endswith('.html') and all(mark not in name for mark in ('.tentative.', '.sub.', '.https.', '.manual.')):
            candidates.append(f'{DIRECTORY}/{name}')
    def get(path):
        return path,fetch(RAW+path)
    with ThreadPoolExecutor(max_workers=6) as pool:
        documents = dict(pool.map(get, sorted(candidates)))
    selected={}
    for path, body in documents.items():
        parser=Resources();parser.feed(body.decode('utf-8',errors='replace'))
        if {HARNESS, REPORT} <= parser.resources <= {HARNESS, REPORT}:
            selected['/'+path]=(body,'text/html; charset=utf-8')
        else:
            skipped.append({'path':'/'+path,'resources':sorted(parser.resources)})
    if not selected:
        raise RuntimeError('no WPT candidate documents matched the predefined selection')
    assets={}
    for name, media in [(HARNESS,'text/javascript'),(REPORT,'text/javascript')]:
        assets[name]=(fetch(RAW+name.removeprefix('/')),media)
    return selected,assets,skipped


def practice(selected, assets):
    payloads = selected | assets
    payloads[REPORT] = (assets[REPORT][0]+COLLECT,assets[REPORT][1])
    class Website(BaseHTTPRequestHandler):
        def log_message(self,*_):
            pass

        def do_GET(self):
            key=unquote(urlsplit(self.path).path)
            if key not in payloads:
                self.send_error(404)
                return
            body,media=payloads[key]
            self.send_response_only(200)
            self.send_header('Content-Length',str(len(body)))
            self.send_header('Content-Type',media)
            self.end_headers()
            self.wfile.write(body)
    s=ThreadingHTTPServer(('127.0.0.1',0),Website)
    threading.Thread(target=s.serve_forever,daemon=True).start()
    return s


def outcome(row):
    try:
        result=json.loads(row['report'])
        return dict(result, passed_file=result['status']==0 and result['total']>0 and result['total']==result['passed'])
    except (KeyError, TypeError, ValueError):
        return {'passed_file':False,'error': 'completion report unavailable'}


def main():
    p=argparse.ArgumentParser()
    p.add_argument('--spindle',type=pathlib.Path,required=True)
    p.add_argument('--blood',type=pathlib.Path,required=True)
    p.add_argument('--out',type=pathlib.Path,required=True)
    arg=p.parse_args()
    selected,assets,skipped=get_corpus()
    paths=sorted(selected)
    site=practice(selected, assets)
    base=f'http://127.0.0.1:{site.server_port}'
    urls=[base+path for path in paths]
    try:
        spindle=subprocess.run([str(arg.spindle.resolve()),'smart','--allow-loopback','--require','report','--spec',SPEC,'--ready','#spindle-wpt-result','--ready-state','attached','--render-timeout','8s','--input','-'],input='\n'.join(urls),text=True,capture_output=True,timeout=240)
        reports=[json.loads(line) for line in spindle.stdout.splitlines()]
        if len(reports)!=len(paths) or [row['url'] for row in reports]!=urls:
            raise RuntimeError(f'Spindle omitted requested tests: {spindle.stderr}')
        def blood(url):
            cli=subprocess.run([str(arg.blood.resolve()),'extract','--wait-for','#spindle-wpt-result','--spec',SPEC,'--timeout','8000',url],capture_output=True,text=True,timeout=12)
            try:
                return outcome(json.loads(cli.stdout))
            except (ValueError,TypeError):
                return {'passed_file':False,'error':cli.stderr.splitlines()[0] if cli.stderr.strip() else f'exit {cli.returncode}'}
        with ThreadPoolExecutor(max_workers=2) as pool:
            upstream=list(pool.map(blood,urls))
    finally:
        site.shutdown()
        site.server_close()
    rows=[]
    for i,path in enumerate(paths):
        local=outcome(reports[i].get('fields',{}))
        if not local['passed_file'] and 'error' in reports[i]:
            local['error']=reports[i]['error']
        rows.append({'path':path,'sha256':hashlib.sha256(selected[path][0]).hexdigest(),'blood':upstream[i],'spindle':local})
    report={'wpt_revision':PIN, 'selection':'All standalone classic dom/nodes/Element-*.html files with only testharness and testharnessreport declared. The stock reporter is augmented after the upstream declarations without changing test assertions. The reporter makes its own result node visible because some fixtures intentionally hide the document. Spindle waits for attachment. Served HTTP loopback; this is not the full WPT runner.', 'excluded':skipped,'files':len(rows),'passed_files':{engine:sum(r[engine]['passed_file'] for r in rows) for engine in ('spindle','blood')},'cases':rows}
    arg.out.parent.mkdir(parents=True,exist_ok=True)
    arg.out.write_text(json.dumps(report,indent=2)+'\n')
    print(json.dumps({'files':len(rows),'excluded':len(skipped),'passed':report['passed_files'],'differences':[r for r in rows if r['blood']['passed_file']!=r['spindle']['passed_file']]}, indent=2))


if __name__=='__main__':
    main()
