import argparse
import hashlib
import html.parser
import json
import pathlib
import platform
import threading
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

from compare import numbers, service
from http.client import HTTPConnection
import time

URLS = [
    'https://example.com/',
    'https://www.gov.uk/browse',
    'https://docs.python.org/3/library/argparse.html',
    'https://docs.djangoproject.com/en/5.2/topics/http/urls/',
    'https://www.w3.org/TR/webdriver2/',
    'https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/a',
    'https://www.gnu.org/software/make/manual/html_node/Introduction.html',
    'https://go.dev/doc/effective_go',
]
SPEC={'title':'title','heading':'h1'}


class Titles(html.parser.HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.tag=''
        self.data={'title':None,'h1':None}
        self.text=[]

    def handle_starttag(self,tag,attrs):
        if tag in self.data and self.data[tag] is None and not self.tag:
            self.tag=tag
            self.text=[]

    def handle_data(self,data):
        if self.tag:
            self.text.append(data)

    def handle_endtag(self,tag):
        if tag==self.tag:
            self.data[tag]=' '.join(''.join(self.text).split())
            self.tag=''


def fetch(url):
    try:
        req=urllib.request.Request(url,headers={'User-Agent':'SpindleBrowser benchmark; one public GET'})
        with urllib.request.urlopen(req,timeout=10) as reply:
            body=reply.read(2*1024*1024+1)
            if len(body)>2*1024*1024:
                raise ValueError('greater than 2 MiB')
            if reply.headers.get_content_type()!='text/html':
                raise ValueError('not text/html')
            final=reply.url
            ct=reply.headers.get('Content-Type','text/html')
            body_encoding=reply.headers.get_content_charset('utf-8')
        ref=Titles()
        ref.feed(body.decode(body_encoding,errors='replace'))
        expected={'title':ref.data['title'],'heading':ref.data['h1']}
        if expected['title'] is None or expected['heading'] is None:
            raise ValueError('no title or h1 from independent parser')
        return {'url':url,'final_url':final,'http_content_type':ct,'bytes':len(body),'sha256':hashlib.sha256(body).hexdigest(),'body':body,'expected':expected}
    except Exception as err:
        return {'url':url,'capture_error':str(err)}


def fetch_lanes(port, origin, specs, count, index, concurrency, engine):
    rows=[]
    connection=HTTPConnection('127.0.0.1',port,timeout=15)
    try:
        for step in range(index,count,concurrency):
            idx=step%len(specs)
            payload={'url':f'{origin}/replay/{idx}', 'spec':SPEC}
            if engine=='blood':
                payload.update(javascript=False,wait_until='load',proxy='http://127.0.0.1:1',no_proxy=['127.0.0.1'],block=['image','font','style','script','media'])
            t=time.perf_counter()
            connection.request('POST','/v1/extract',json.dumps(payload),{'Content-Type':'application/json'})
            response=connection.getresponse()
            data=response.read()
            ms=(time.perf_counter()-t)*1000
            try:
                value=json.loads(data)
            except (ValueError,TypeError):
                value=None
            if response.status!=200 or value!=specs[idx]['expected']:
                raise RuntimeError(f'{engine} rejected or mis-extracted {idx}: {response.status} {value!r}')
            rows.append(ms)
    finally:
        connection.close()
    return rows


def batch(port,origin,corpus,count,engine):
    concurrency=2
    with ThreadPoolExecutor(max_workers=concurrency) as pool:
        start=time.perf_counter()
        running=[pool.submit(fetch_lanes,port,origin,corpus,count,i,concurrency,engine) for i in range(concurrency)]
        latencies=[t for f in running for t in f.result()]
        seconds=time.perf_counter()-start
    return {'pages_per_s':len(latencies)/seconds,'latency_ms':numbers(latencies),'requests':len(latencies),'seconds':seconds}


def main():
    p=argparse.ArgumentParser()
    p.add_argument('--spindle',type=pathlib.Path,required=True)
    p.add_argument('--blood',type=pathlib.Path,required=True)
    p.add_argument('--out',type=pathlib.Path,required=True)
    args=p.parse_args()
    with ThreadPoolExecutor(max_workers=4) as pools:
        snapshots=list(pools.map(fetch,URLS))
    corpus=[v for v in snapshots if 'body' in v]
    if not corpus:
        raise RuntimeError('no public HTML could be recorded')
    class Replay(BaseHTTPRequestHandler):
        def log_message(self,*_):
            pass
        def do_GET(self):
            try:
                id=int(urlsplit(self.path).path.removeprefix('/replay/'))
                if id<0: raise IndexError(id)
                page=corpus[id]
            except (ValueError,IndexError):
                self.send_error(404)
                return
            self.send_response_only(200)
            self.send_header('Content-Type',page['http_content_type'])
            self.send_header('Content-Length',str(len(page['body'])))
            self.end_headers()
            self.wfile.write(page['body'])
    svr=ThreadingHTTPServer(('127.0.0.1',0),Replay)
    threading.Thread(target=svr.serve_forever,daemon=True).start()
    origin=f'http://127.0.0.1:{svr.server_port}'
    bins={'blood':args.blood.resolve(),'spindle':args.spindle.resolve()}
    gates=[]
    results={k:[] for k in bins}
    try:
        import contextlib
        with contextlib.ExitStack() as stack:
            ports={engine:stack.enter_context(service(path,engine,2,10000))[0] for engine,path in bins.items()}
            for i,page in enumerate(corpus):
                verified={}
                for engine,port in ports.items():
                    connection=HTTPConnection('127.0.0.1',port,timeout=15)
                    try:
                        payload={'url':f'{origin}/replay/{i}','spec':SPEC}
                        if engine=='blood': payload.update(javascript=False,wait_until='load',proxy='http://127.0.0.1:1',no_proxy=['127.0.0.1'],block=['image','font','style','script','media'])
                        connection.request('POST','/v1/extract',json.dumps(payload),{'Content-Type':'application/json'})
                        res=connection.getresponse();raw=res.read()
                        try: data=json.loads(raw)
                        except (TypeError,ValueError): data=None
                        verified[engine]={'status':res.status,'value':data,'agrees_with_independent_parser':res.status==200 and data==page['expected']}
                    finally:
                        connection.close()
                gates.append({'url':page['url'],'expected':page['expected'],'observed':verified})
            if len(corpus)==len(snapshots) and all(all(v['agrees_with_independent_parser'] for v in g['observed'].values()) for g in gates):
                for i in range(5):
                    for engine in ('blood','spindle') if i%2==0 else ('spindle','blood'):
                        results[engine].append(batch(ports[engine],origin,corpus,len(corpus)*30,engine))
    finally:
        svr.shutdown();svr.server_close()
    report={'capture_utc':time.strftime('%Y-%m-%dT%H:%M:%SZ',time.gmtime()),'policy':'Eight predeclared documentation URLs, one public capture per URL, timed locally without network. All eight must load and both outputs must match the independent HTMLParser title and first h1 in the untimed gate before any speed figure is published. Zero exclusions from timed runs.', 'host':platform.platform(),'captures':[{k:v for k,v in page.items() if k!='body'} for page in snapshots],'gates':gates,'trials':results,'summary':{engine:numbers([r['pages_per_s'] for r in rows]) if rows else None for engine,rows in results.items()}}
    args.out.parent.mkdir(parents=True,exist_ok=True)
    args.out.write_text(json.dumps(report,indent=2)+'\n')
    print(json.dumps({'recorded':len(corpus),'targets':len(snapshots),'mismatches':[g for g in gates if not all(v['agrees_with_independent_parser'] for v in g['observed'].values())],'summary':report['summary']},indent=2))


if __name__=='__main__':
    main()
