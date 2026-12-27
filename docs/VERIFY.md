# Verify the release

Run these from the top of the extracted folder. The race detector needs a working C compiler. The browser fixture tests need Python 3.10+, Node 22+, and Chrome with a working sandbox. The test pages are served on loopback and do not require an account, API key or payment.

```sh
go vet ./...
go test -race ./...
npm ci
npm test
CGO_ENABLED=0 go build -buildvcs=false -trimpath -ldflags='-s -w' -o spindle .
python3 bench/e2e.py --bin ./spindle
python3 bench/smart_pipeline.py --candidate ./spindle --candidate-helper ./browser/render.mjs
python3 bench/resident.py --bin ./spindle
python3 bench/resident.py --bin ./spindle --spare --verify-expiry
python3 bench/lifecycle.py --bin ./spindle
```

The Go tests cover ordinary URL, address and redirect policies, encoding and malformed HTML, selector errors, first eligible matches, text and link bounds, the local HTTP interface, destination scopes, and timeout reporting. The browser smoke test checks an actual scripted page, state and link changes, PNG dimensions, PDF generation, HTML export, distinct output paths, the one-fetch comparison, readiness handling, a permitted resource origin, cross-origin read policy, recovery from failed resource responses, ordered errors, and two fresh browser contexts sharing a process. The resident fixture checks opt-in behavior, fresh contexts, a hidden readiness marker, busy responses, static requests during rendering, repeated timeout recovery, client disconnects, spare expiry and process cleanup. The Linux lifecycle check tests graceful HTTP shutdown and no live renderer children after interruption or deadline. Linux start-up checks Chromium’s built-in namespace and seccomp sandbox status. The release was run on Linux x86-64. Binaries for Linux arm64 and both Mac architectures were cross-compiled, not runtime-tested.

Use the bundled `sample/capture.png` and `sample/capture.pdf` to see the fixture output. `sample/capture-result.json` records the matching source and rendered values. Downloaded or captured HTML can contain active scripts; inspect it as source, not in a privileged origin.

For the comparison scripts, download the Linux x64 binary from the [Blood Browser v0.1.3 official release](https://github.com/context-dot-dev/blood-browser/releases/tag/v0.1.3) and verify its archive against the supplied `SHA256SUMS`. Decompress it and make the local binary executable. Then run:

```sh
python3 bench/compare.py --spindle ./spindle --blood ./blood-browser \
  --requests 480 --trials 7 --concurrency 2 --blood-max-pages 10000 \
  --out results/tuned-two.json
python3 bench/compare.py --spindle ./spindle --blood ./blood-browser \
  --requests 480 --trials 7 --concurrency 8 --out results/default-eight.json
python3 bench/wpt_slice.py --spindle ./spindle --blood ./blood-browser \
  --out results/wpt.json
```

The WPT script downloads tests from one pinned revision, then runs them against loopback. `bench/public_replay.py` makes one public capture of each declared documentation URL, then checks local replay. Its timings are suppressed if any capture or proof gate fails. Its output contains digests and extracted values rather than copies of the public pages.

`results` in these commands is local scratch output. The packaged measurements are in `measurements/` and the release binaries' checksums are in `SHA256SUMS`.

`npm test` also runs independent spare-cache tests with controlled time. `--verify-expiry` spends 31 real seconds idle and checks that storage still does not cross captures after expiry.

To reproduce the cold-start measurements, download or build Spindle 0.1.2 as the baseline, keep its helper next to its own installation, and run:

```sh
python3 bench/cold_start.py --baseline /path/to/0.1.2/bin/spindle-linux-amd64 \
  --baseline-helper /path/to/0.1.2/browser/render.mjs --candidate ./spindle \
  --candidate-helper ./browser/render.mjs --blood ./blood-browser \
  --out results/cold-start.json --runs 11
```

The benchmark uses a separate temporary private cache for its populated-cache trials and records the first cache write separately. Put no other load on the machine during a timing run.

The ordered batch test holds the second origin until it receives the first rendered row. To measure the same pipeline with fixed origin delays, compare against an extracted 0.1.3 build:

```sh
python3 bench/smart_pipeline.py --candidate ./spindle --candidate-helper ./browser/render.mjs \
  --baseline /path/to/0.1.3/bin/spindle-linux-amd64 \
  --baseline-helper /path/to/0.1.3/browser/render.mjs \
  --runs 11 --out results/smart-pipeline.json
```


To separate field processing from browser launch:

```sh
go test -run '^$' -bench '^BenchmarkRenderedOutput' -benchmem -benchtime=300ms -count=7
```

The separate [native lab](../lab-native/README.md) has its own build, test and comparison commands. Keep benchmarked binaries on local disk.
