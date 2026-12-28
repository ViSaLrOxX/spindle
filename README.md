# Spindle

Spindle reads pages without launching a browser. If the page needs JavaScript, it can open it in a fresh Chromium context. Use `compare` to see what was missing from the original response, or `smart` to only render pages when a field you need is missing.

Spindle is a headless tool for reading pages and capturing evidence. It is not a desktop browser, a login or form automation tool, or a new layout engine.

## Start here

Build from source with Go 1.26.6 or later, and Node 22 or newer for the build step that generates the embedded engine's bytecode. The release archive includes ready-built binaries for macOS and Linux, so a build is only needed when you work on the source.

```sh
sh native/build.sh
CGO_ENABLED=0 go build -buildvcs=false -trimpath -ldflags='-s -w' -o spindle .
sh spindle.sh snapshot 'https://example.com/'
sh spindle.sh extract --spec '{"heading":"h1","title":"title"}' 'https://example.com/'
```

Run `native/build.sh` before the first build: it installs the helper packages, bundles the DOM library and the page shim, and compiles both to the bytecode the binary embeds. A plain `go build` on a fresh checkout fails without it. The build step needs Node; running the static commands needs neither Node nor Chrome.

To run `render`, `compare`, `serve --render`, or a `smart` job that needs JavaScript, install Node 22 or newer and Google Chrome, then run `npm ci` in the extracted folder. On Linux, the default browser path is `/usr/bin/google-chrome`. Set `CHROME_BIN` to an absolute path for another compatible Chromium installation. Keep Chromium's sandbox available. On Linux, Spindle must run as an unprivileged user and checks Chromium's sandbox status before capturing a page.

## Compare the source and rendered page

Run the built-in fixture from one terminal:

```sh
python3 bench/fixture.py --port 8090
```

In another:

```sh
sh spindle.sh compare --allow-loopback \
  --spec '{"availability":"#status","price":"#price"}' \
  --screenshot capture.png --pdf capture.pdf --html-out rendered.html \
  http://127.0.0.1:8090/dynamic
```

The fixture changes `availability` from `Checking inventory` to `In stock`, fills in `24.00`, and adds a `View availability` link. The JSON keeps both snapshots, reports field and link changes, and records the capture mode and browser version. The screenshot, PDF and document are taken sequentially; their reported timestamps are not an atomic observation. `--ready '#status[data-ready]'` is available if JS fills in content after load. Add `--ready-state attached` when an element may signal readiness without being visible. Output files must not already exist.

Use `--timings` on `render` or `compare` to see where a fresh process spends time. The stages overlap: for example, the initial HTTP request runs while Node starts Chromium, so do not add the stage values to get wall time.

For repeated one-off commands, Node 22.8 or later can reuse its on-disk module compilation when explicitly requested. Use an existing `0700` directory that you own, under a path that other users cannot replace. The check covers the selected directory, not who can rename its parent. For example, from a private directory in your home folder:

```sh
mkdir -m 700 .spindle-module-cache
sh spindle.sh render --compile-cache .spindle-module-cache --timings 'https://example.com/'
```

The first invocation populates the cache; later invocations still start and sandbox a fresh browser. This stores compiled helper modules, not page data, cookies or login state. Leave the flag off for a first run or where persistent files are unwanted. You can delete this directory after rendering stops.

## Read a list of pages

```sh
sh spindle.sh extract --workers 4 --input urls.txt \
  --spec '{"heading":"h1","title":"title"}' > fields.jsonl
```

`--input -` reads stdin. Output stays in input order. A failed row stays in the output with its URL and an error; the exit code is nonzero. To render only when a required field is blank or absent:

```sh
sh spindle.sh smart --input urls.txt \
  --spec '{"heading":"h1","price":"[data-price-ready]"}' \
  --require heading --require price > fields.jsonl
```

Static fetches run in parallel in bounded groups. Spindle processes rows in input order without waiting for a later static fetch to finish before starting an earlier row's browser fallback. Browser fallbacks share one Chromium process but create and close a clean context for each page. An unresolved or truncated required field is an error. The tool does not guess whether nonempty text is a placeholder; use a selector that only matches the ready state or use `render` explicitly.

## Call it from a local program

```sh
sh spindle.sh serve --port 9227 --workers 4
curl -fsS http://127.0.0.1:9227/v1/extract \
  -H 'Content-Type: application/json' \
  --data '{"url":"https://example.com/","spec":{"heading":"h1"}}'
```

The HTTP service binds IPv4 loopback. It exposes `GET /health` and `POST /v1/extract`, `/v1/html`, and `/v1/snapshot`. These endpoints are static. `html` parses and serializes HTML and serves it as plain text over HTTP; don't insert it into a trusted page. `snapshot` gives you the final URL and status, title, text, links, fields, byte count, and SHA-256 of the source body. A rendered snapshot hashes the serialized DOM instead. Hashes describe different representations, so hash inequality alone does not prove that JavaScript changed a page.

For repeated JavaScript extraction, opt in to a resident Chromium process. Start the fixture shown above first:

```sh
sh spindle.sh serve --render --allow-loopback --port 9227
curl -fsS http://127.0.0.1:9227/v1/render-extract \
  -H 'Content-Type: application/json' \
  --data '{"url":"http://127.0.0.1:8090/dynamic","spec":{"status":"#status","price":"#price"},"ready":"#status[data-ready]"}'
```

Omit `--allow-loopback` for public pages. The service starts Chromium in the background; the first render may still wait for startup. `/health` reports that HTTP is up, not that Chromium is ready. Each job gets a fresh browser context. Only one render runs at a time; another receives 503, while static requests continue. The render endpoint returns CSS fields only, with no screenshot, PDF, arbitrary file path, or extra resource origins accepted. Use `render` for those captures. An optional `ready_state: "attached"` waits for presence without requiring visibility. Keep this service local.

For repeated renders with pauses between them, `serve --render --render-spare` prepares one unused Chromium context after each job. It is discarded after 30 seconds if nobody takes it. A context is never used for more than one page. This can cut latency between paced requests at the cost of extra temporary browser memory. It did not improve back-to-back requests in the local benchmark. Leave it off if you are streaming jobs or tight on memory.

## Scope

- Use absolute HTTP(S) URLs. Static mode fetches HTML but doesn't load assets or run JS. CSS fields use ordinary selectors and return the first match's normalized DOM text, or null. This is not the browser's CSS-computed visible text. Individual field values are capped at 32 KiB. Snapshots report field, title, text or link-list truncation. Link duplicates use the first occurrence.
- Browser mode uses an empty browser profile. The broker reads with GET, ignores account cookies and credentials, and defaults to the document origin. Add `--resource-origin https://assets.example.org` for a known extra subresource origin. An approved resource origin does not grant cross-origin reads. These still need an upstream CORS response, and the broker does not forward credentials or run preflights. Resource redirects, WebSockets and service workers aren't supported. Expect missing content from sites that require logins, third-party iframes, POST requests, or unlisted CDNs.
- The capture path has origin checks, bounded response bodies and deadlines. The normal URL policy excludes private addresses. `--allow-loopback` is only for local fixtures you intend to contact. This is a local tool, not a security-reviewed service to expose to untrusted clients.
- This release does not implement a CDP or WebDriver server, password storage, interactive navigation, or anti-bot workarounds. Use it where a static-first reader fits the job.

See [measurements](docs/BENCHMARKS.md), [design and upstream review](docs/DESIGN.md), and [test commands](docs/VERIFY.md).

## Fast lane

`render --native` answers a page with an embedded JavaScript engine before it starts Chromium. When the engine can answer, it returns the same snapshot fields in a few tens of milliseconds; when it cannot, it declines and Chromium runs instead, so the field values are never a guess. Without the flag nothing changes.

The engine runs in a separate process with its own user, network, IPC and mount namespaces, and reads nothing itself. Those namespaces are Linux features, so the lane is Linux-only: on macOS and other platforms it declines every page and Chromium answers, rather than running page script without that isolation. The page and every script, stylesheet or fetch it asks for arrive from the parent process over a pipe, and the parent applies the same URL policy it applies to the browser.

It declines rather than approximates. A page goes to Chromium when it reads the wall clock, needs layout the engine does not compute, loads a script that could not be fetched, reports a size that only the viewport decides, or uses a stylesheet that arrived with a type a browser would refuse.

`spindle native --spec '{"price":"#price"}' URL` runs the lane alone, without any browser. `spindle native --batch` answers a stream of `{url, spec}` lines from one warm process, and `--fallback` sends a declined page in that stream to Chromium.

See [measurements](docs/BENCHMARKS.md) for what the lane answers and how it compares, including the pages where it is behind.
