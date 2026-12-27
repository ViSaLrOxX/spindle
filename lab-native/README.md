# Native JavaScript experiment

A separate experiment, not part of the Spindle binary and not an option for arbitrary sites. It runs only the test pages bundled in `pages/`, using [QuickJS compiled to pure Go](https://pkg.go.dev/modernc.org/quickjs) and the [linkedom](https://github.com/WebReflection/linkedom) DOM library. There is no layout or CSS engine.

## Build

Needs Go and Node. The build downloads the pinned libraries into `js/node_modules`, bundles them into `gen/` and compiles the DOM library to engine bytecode.

```sh
cd js
npm ci
npm run build
cd ..
CGO_ENABLED=0 go build -buildvcs=false -trimpath -ldflags='-s -w' -o native-fixture .
go test ./...
```

## Compare

From the project root, with Spindle built, `npm ci` done and a Bubblewrap 0.11 binary at `$BWRAP`:

```sh
python3 bench/native_lab.py --native lab-native/native-fixture --sandbox "$BWRAP" \
  --blood ./blood-browser --spindle ./spindle --out results/native-pages.json
```

Keep every binary and `node_modules` on a local disk. See the correction below.

## Results

47 small test pages covering DOM changes, events, timers, promises, fetch, modules, selectors, text handling, React, Preact, Vue, jQuery and custom elements, plus APIs that need layout or are not implemented. Chromium's field values are the reference.

| Engine | Correct | Declined | Wrong | Median on correct pages |
|---|---:|---:|---:|---:|
| This experiment, sandboxed | 41 | 6 | 0 | 21.4 ms |
| Blood 0.1.3 | 47 | 0 | 0 | 5.3 ms |
| Spindle with Chromium | 47 | reference | | 888 ms |

Blood is ahead on both coverage and speed. Earlier runs gave 37 of 46 at 20.5 ms, 25 of 34 at 20.3 ms, and 18 of 28 at 20 ms. See the [raw trials](../measurements/native-pages.json).

A declined page stops with an error: missing layout, computed style, `Intl`, `document.write` or a script that throws. Zero wrong answers applies to these pages only. Several would have been silently wrong until they were handled: layout reads, live element lists, an unhandled module rejection, and a window `DOMContentLoaded` listener. There is no automatic fallback to Chromium yet.

## Correction

Earlier notes said a Goja prototype here beat Blood on cold start, 9.09 ms against 33 to 46 ms. That was wrong. Blood's binary was being run from a slow network-mounted folder while the prototype ran from local disk. With both on local disk, Blood measured 7.25 ms and that prototype 10.01 ms, against 46.33 ms for Blood from the mounted folder in the same session ([trials](../measurements/disk-effect.json)).

## Why the engine changed

The first prototype used [Goja](https://github.com/dop251/Goja), which cannot load ES modules and lacks async generators and top-level await. On every tenth file of the test262 language and built-in suites, leaving out Temporal, negative, module and special-host tests (3,766 run), Goja passed 80.9%, its fork Sobek 81.2%, pure-Go QuickJS 95.4% and native QuickJS-NG 97.0%. QuickJS through WebAssembly was slow to start in an earlier trial because of the wrapper, not the engine.

## Warm lane

`--serve` reads one page name per line and answers with JSON, reusing prepared engines from a spare pool so a page pays only for its own work. Measured on the 47 pages, three passes, local disk: median 2.2 ms per page, mean 5.7 ms, 90th percentile 17 ms, about 175 pages per second. Preparing one engine costs about 7 ms, which the pool hides from latency but not from throughput. That is a warm process, not a cold one: a cold sandboxed run is still about 20 ms.

## What the review changed

An outside review of the runner found these, now fixed: a rejected module promise was discarded instead of declining, external modules were evaluated without their own URL so relative imports resolved wrongly, the time limit applied per call rather than per page, the standard helper wrote page `console.log` into the JSON result, timers used a virtual clock while `Date.now` used the real one, the DOM library parsed the page with different rules from the extractor, and the page could overwrite the harness functions. It also listed silent differences now handled: `window` `DOMContentLoaded`, `nomodule` and non-JavaScript script types, fetch returning a resolved 404 rather than rejecting, `matchMedia`, form values, link resolution, inline handlers and a short grace period after the page signals it is done.

Still not handled: unhandled promise rejections that no code awaits (the engine wrapper does not expose a rejection tracker), shadow DOM content, `this` inside a delegated listener, parser-blocking script order (the whole document is parsed before the first script runs, so early scripts see later elements), and any layout or CSS answer.

A page can only read its own markup and the shared files beside it, not another page's HTML or the field lists. `--page-worker` refuses to run outside the sandbox; `--unsandboxed URL` is the development path and the comparison never uses it.

## Limits

The host fetches each page over loopback and checks every byte against the bundled copy before the worker runs it. The Linux worker has no host network, a cleared environment, only its own executable mounted and limits on time and memory. These are limited checks, not a security review. The engine is C translated to Go using unsafe memory, so it does not have the memory safety of a pure Go interpreter. Do not run untrusted pages with it.
