# Performance and compatibility

**Which numbers are current.** Only two sections describe the build in this repository: [278 pages on one machine](#278-pages-on-one-machine) for the lane, and [Where the lane's own time goes](#where-the-lanes-own-time-goes) for the phase split. Everything else, including the sections named 0.1.1 to 0.1.5 and the matched static, cold JavaScript, Web Platform Tests and public replay sections, records earlier builds and is kept for the record. Those figures were correct for the build they name and are not current measurements of this one.

**Correction to cold-start comparisons.** Blood's "44 ms" and "33 to 46 ms" cold times below, and every cold comparison built on them, came from running its binary out of a slow network-mounted folder. From local disk the same binary takes about 7 ms on the scripted fixture (7.25 ms against 46.33 ms from the folder, 15 interleaved runs, [trials](../measurements/disk-effect.json)). Spindle's Chromium path measured 943 ms from local disk and 989 ms from the folder. Blood is much further ahead on cold start than the older sections say. The static throughput tests time long-running services and were not rerun.

## Bottom line

This section describes the 0.1.0 build and is kept for the record. On two local HTML extraction fixtures, Spindle was **1.86–2.07× faster** than the tuned Blood Browser 0.1.3 control and used **about 29% less sampled peak PSS**. Both returned the same four CSS field values on every measured page. In the same lab, Spindle was **about 26× slower** to run a cold JavaScript extraction, which the 0.1.0 build answered only through Chromium. The current build answers that path with the embedded lane as well; see the last section for its numbers. This is a win for a static-first workflow, not a faster general browser.

## Matched static extraction

Both services fetched the same local HTTP pages and extracted four identical values with JS disabled (`heading`, `status`, `price`, `code`). The driver verified status and values for every request and aborted rather than discarding a failed trial. The fixtures are about 2.2 KB and 14.5 KB before headers. The two-client setup matches the two CPUs exposed to the processes; Blood's worker retirement threshold was raised to 10,000 pages to give it a stable warm run. The median of seven alternating, 480-request trials per cell is shown. p95 is calculated within each trial and shown as the median of those trial p95s. PSS is a process-tree sample from a separate diagnostic run; it is not a guaranteed true peak.

| Two workers and clients | Spindle | Blood 0.1.3 | Spindle difference |
|---|---:|---:|---:|
| Small: pages/s | 2,769 | 1,338 | 2.07× throughput |
| Large: pages/s | 2,251 | 1,208 | 1.86× throughput |
| Small: p95 per request | 1.02 ms | 1.84 ms | 45% lower |
| Large: p95 per request | 1.30 ms | 2.02 ms | 36% lower |
| Small: sampled peak PSS | 13.51 MiB | 19.11 MiB | 29% lower |
| Large: sampled peak PSS | 13.89 MiB | 19.63 MiB | 29% lower |

The eight-worker follow-up on the same two CPUs used the release's default Blood worker retirement setting. It measured 3,153 vs 437 pages/s for the small fixture and 2,748 vs 430 for the larger one. That result is specific to the higher-concurrency configuration; the tuned two-client result above is the more conservative headline. The experiment didn't isolate the causes of Blood's extra latency at eight workers.

The Linux x86-64 Spindle executable is **8,437,922 bytes**, compared with **27,259,672 bytes** for the unpacked Blood release. This is the native Spindle binary used by the static path. It excludes the installed Chromium, Node and Playwright required by the rendering path. Blood's single executable includes its engine.

## Cold JavaScript path

Seven alternating cold CLI runs on the same local scripted fixture. Both commands checked the same three extracted values after the script ran. Elapsed time covers process startup, capture and exit, not just navigation. Spindle's command also produced its snapshot manifest.

| Cold scripted command | Spindle | Blood 0.1.3 |
|---|---:|---:|
| Median wall time | 1,012 ms | 39.7 ms |
| Best and worst | 972–1,064 ms | 36.4–43.8 ms |

Spindle's optional Chromium mode is for compatibility or capture, not for winning the cold-render benchmark. `smart` avoids the launch on static successes and keeps one Chromium process warm across browser fallbacks. No warm Chromium or real-web speed ratio is claimed.

## Web Platform Tests

The test slice uses the same pinned upstream WPT revision named in Blood's published report, [`38815ba`](https://github.com/web-platform-tests/wpt/tree/38815ba225aac5315b7a87d3f9e300f48053e2e7/dom/nodes). It includes all ordinary `Element-*.html` files in `dom/nodes` whose declared external elements use only `testharness.js` and `testharnessreport.js`. The HTML and assertions are unmodified. A completion callback adds machine-readable results; the tests are served over loopback HTTP without `wptserve`. This setup excluded 11 candidates that did not meet the resource rule. Both tools passed **24 of the same 27 test files counted**, with different failures: Spindle passed `Element-closest.html`, Blood passed `Element-setAttributeNodeNS.html`, and two files didn't produce a completion result for either. A completion result and all subtests passing are required. This is a narrow test of DOM behavior, not a full-suite score or browser certification.

## Public replay correctness gate

A separate predefined set of eight public documentation URLs was attempted once per site. Six yielded recordable HTML during this run. On those six, Spindle's title and first heading matched an independent Python parser; Blood's CSS extraction returned the same headings and blank `<title>` values. Blood documents its CSS extraction as visible text and has a separate metadata endpoint, so the CSS title mismatch is a semantics difference, not proof that Blood can't read titles. The run withheld a speed figure because the predefined eight-page, two-engine correctness gate did not pass.

## Reproduce

Linux x86-64 with two visible Intel Xeon CPUs, Go 1.26.6, Python 3.10.12, Node 22.24.0, Playwright Core 1.66.1 and Chrome 159.0.8154.58. Chrome reported an active namespace and seccomp sandbox in the Linux run. Static timing is local; there is no public network involved in those timing loops. Timings and sampled memory are fixture-specific; CPU use wasn't measured. Raw trial values, binary digests and individual WPT verdicts are in the ZIP's `measurements/` folder. See [verification commands](VERIFY.md).

## 0.1.1 measurements

The earlier sections describe 0.1.0. This iteration adds overlapping startup and an optional resident render service. All timings below are medians from the same machine and matched local fixtures; the raw trials are linked by name in `measurements/`.

| JavaScript pathway | Spindle 0.1.0 | Spindle 0.1.1 | Blood 0.1.3 |
|---|---:|---:|---:|
| Cold CLI, no added origin delay | 944 ms | 937 ms | 42 ms |
| Cold CLI, 350 ms added document delay | 1,276 ms | 948 ms | 395 ms |
| Warm HTTP, no added origin delay | Not offered | 141 ms | 5.4 ms |

Each cold cell had 11 fresh processes in rotating order. Each warm cell had 30 measured calls in alternating order, after three warm-up calls, with one client and a new HTTP connection per request. The values were checked after the same external script ran. The browser service was materially faster than launching Spindle on every call, but Blood remained faster in both cold and warm modes. The 350 ms experiment isolates how much of an origin wait can overlap startup; it is not a real-web speed estimate. See `javascript-0.1.1.json`.

The new binary's static-vs-Blood run measured 3,046 versus 1,501 pages/s for the small fixture, and 2,352 versus 1,396 for the larger one (2.03× and 1.68×). Sampled peak PSS was 13.47 versus 18.38 MiB and 13.55 versus 18.89 MiB. Each cell includes seven alternating 480-request trials, with every result checked at two clients. This rerun is not a paired 0.1.0 comparison and does not estimate improved static speed over 0.1.0. See `tuned-two-0.1.1.json`.

The WPT replay now waits for reporter attachment and makes the reporter node visible for both engines. Two tests intentionally hide the document; the old reporter failed to produce an extractable result there. Both tools count **26/27** with the corrected reporter and the same pinned tests. Spindle passes `Element-closest.html`, and Blood passes `Element-setAttributeNodeNS.html`. This is a harness correction, not a browser engine conformance gain. See `wpt-dom-slice-0.1.1.json`.

## 0.1.2: paced resident requests

With `serve --render --render-spare`, Spindle parks one fresh blank Chromium context after a capture, for up to 30 seconds. The local comparison used the same 0.1.2 build in both modes, four separate service runs in ABBA order and 36 single-client calls per setting and pace. Each call checked the same three JS-populated fields. Pause means the minimum gap after a response, excluding the next request's measured latency.

| Pause after response | Default | With spare |
|---|---:|---:|
| None | 142 ms | 149 ms |
| 75 ms | 138 ms | 73 ms |
| 200 ms | 139 ms | 58 ms |

The spare helps when work arrives intermittently. It was slower on back-to-back calls. It does not affect the cold CLI. At a quarter-second idle, total process-tree PSS samples with the spare were 488–495 MiB versus 427–430 MiB without it. This is a same-build Chromium comparison, not a new Blood measurement. See `resident-spare-0.1.2.json`.

The unchanged WPT replay still counted 26/27 for each engine in this revision. See `wpt-dom-slice-0.1.2.json`.


## 0.1.3: fresh process and module compilation

Each cell is the median of 11 fresh CLI processes in rotating order, on matching local fixtures. Spindle starts fresh Chromium in every cell. The last Spindle column starts with its Node module cache already populated; it is not a clean install.

| Fixture | Spindle 0.1.2 | Spindle 0.1.3 | 0.1.3, populated module cache | Blood 0.1.3 |
|---|---:|---:|---:|---:|
| HTML, no script | 923 ms | 926 ms | 869 ms | 34 ms |
| Scripted page | 969 ms | 968 ms | 915 ms | 44 ms |
| Same scripted page, 350 ms extra document delay | 978 ms | 973 ms | 928 ms | 397 ms |

The default is essentially unchanged. For the scripted page without origin delay, the median before the helper's first statement fell from 320 to 272 ms with a populated cache; Chromium still took about 144 ms to launch and its sandbox check about 190 ms. The initial fetch took about 2 ms with no extra delay and 353 ms with it. Fetch and startup overlap, so those times should not be added. The cache does not close the fresh-process gap with Blood. The first cache write took 1,033 ms on the scripted fixture, a single observation rather than a median. `go_to_snapshot` starts after argument checks, includes extraction and any requested export, and ends before final output and worker shutdown. The table uses external wall time, including shutdown and any cache write. The operating system file cache was not flushed. See [raw trials and binary digests](../measurements/cold-start-0.1.3.json) and the [Node documentation on the module compile cache](https://nodejs.org/download/release/v22.24.0/docs/api/module.html).

The [pinned WPT replay](../measurements/wpt-dom-slice-0.1.3.json) again counted 26/27 files for each engine. It does not measure startup or full WPT conformance.


## 0.1.4: ordered batches with a slow neighbor

This measures `smart` with two URLs and two static workers. The first URL needs JavaScript; the second is plain HTML from a separate loopback origin. That origin adds a controlled delay. Each cell is the median of 11 fresh CLI processes per version, in alternating order, checking both returned rows.

| Extra delay on second origin | 0.1.3 first row | 0.1.4 first row | 0.1.3 last row | 0.1.4 last row |
|---|---:|---:|---:|---:|
| None | 918 ms | 925 ms | 918 ms | 925 ms |
| 650 ms | 1,571 ms | 921 ms | 1,572 ms | 921 ms |
| 1,200 ms | 2,117 ms | 903 ms | 2,117 ms | 1,224 ms |

Spindle overlaps the first page's browser work with the second origin's wait instead of doing them in sequence. These are batch results, not an improvement to one-page `render` startup or a comparison with Blood. Output stays in order, so a slow earlier row can still hold back later rows. [Raw timings and binary digests](../measurements/smart-pipeline-0.1.4.json) include time to process exit separately.

We also tested a whitespace-minified copy of Playwright and an alternate JavaScript runtime on the previous build. On the repeated dedicated script fixture they saved about 33 ms and 11 ms respectively, while Blood remained much faster. The alternate runtime also failed the Node compile-cache integration check. Neither dependency change ships. [Raw experiment](../measurements/light-helper-experiment-0.1.4.json).

The [pinned DOM replay](../measurements/wpt-dom-slice-0.1.4.json) again counted 26/27 files for each engine. It is not a full conformance result.


## 0.1.5: field-only output and a separate native experiment

The `smart` browser fallback no longer builds a full Go snapshot when it returns only CSS fields. Chrome still produces the same bounded HTML, and Spindle uses the same Go parser and selectors. This does not change `render` or `compare`, and there is no claim that it changes Chromium startup latency.

In an isolated Go benchmark after browser capture, the field-only path took 20.5 µs instead of 40.3 µs on a 16-link document. With 20,000 links it took 20.5 ms instead of 25.1 ms and allocated 10.5 MB instead of 13.4 MB per operation. These are stage measurements, medians of seven Go benchmark runs, not elapsed browser-render times. See [the benchmark output](../measurements/rendered-field-stage-0.1.5.txt).

[Blood's v0.1.3 source](https://github.com/context-dot-dev/blood-browser/blob/v0.1.3/pkg/app/render.blood) also only assembles the output requested. It opens a native page directly inside the CLI process, executes scripts in its own [bytecode engine](https://github.com/context-dot-dev/blood-browser/blob/v0.1.3/pkg/engine/js/bytecode.blood), then reads fields from its live DOM with style information. Blood's own stages on the local scripted inventory fixture show 41.2 ms external wall time with JS, versus 33.8 ms without JS. Without JS it returned the original placeholders instead of the expected fields. [The upstream timings](../measurements/blood-0.1.3-internal-timings.json) contain per-run stage values. This is not portable to Chromium by changing one dependency or flag.

The [native lab](../lab-native/README.md) has since moved to QuickJS and a set of 47 pages. Its earlier claim of beating Blood is withdrawn. On local disk Blood answered 47 of 47 pages at 5.3 ms median and the lab 41 of 47 at 21.4 ms, with the rest declined rather than guessed. In a warm process the lab answers a covered page in about 2.2 ms, but a cold sandboxed run still costs about 20 ms.

The final regular Spindle binary retained its static lead on the matched two-client local HTTP fixtures: 2,729 vs 1,320 pages/s on the small fixture (2.07×), and 2,240 vs 1,206 on the expanded one (1.86×). Seven alternating 480-request trials checked the extracted values. This is a same-run comparison against Blood, not a version-over-version static gain. See [raw static trials](../measurements/static-regression-0.1.5.json).

The regular Chromium path and Blood each passed 26/27 files again on the [pinned DOM slice](../measurements/wpt-dom-slice-0.1.5.json). The native lab was not evaluated on WPT.

## Fast lane, 66 pages

The lane that runs before Chromium now answers most of the local fixture corpus on its own. Every page was served from loopback, answered once by the lane, once by Blood 0.1.3 and once by Spindle's Chromium path as the reference, all from local disk.

| Measure | Value |
| --- | --- |
| Pages answered by the lane | 61 of 66 |
| Pages answered by Chromium | 5 |
| Correct against the Chromium reference | 63 |
| Wrong | 0 |
| Two engines agree, reference differs | 3 |
| Lane median | 34.8 ms |
| Chromium median on the same pages | 955 ms |
| Mixed median | 35.5 ms |
| Mixed mean | 107.6 ms |
| Blood median | 10.6 ms |

The five pages Chromium answered are the elapsed-time page, which the lane declines because it fakes the clock; a page that asks for a width only the viewport decides, which the lane declines rather than assuming the window has no scrollbar; and three pages that ask for positions or flowed heights, which need layout the lane does not compute. One of those three caught a real bug: the lane used to answer a scroll height with the element's own height, which is wrong whenever content overflows, so scroll sizes now decline.

The three pages where the lane and Blood agree with each other and disagree with the reference involve module loading and asynchronous work; the membership of that set changes between runs, so treat it as a reference question to settle rather than a lane result.

Blood remains faster on a single cold page: 8.1 ms against 33.5 ms. The lane's advantage is inside a running process. `native --batch` answers a stream of pages from one warm worker at about 3.4 ms median per page on a 47-page corpus, and its optional `--fallback` sends a declined page to Chromium so a batch never returns an unanswered page.

Raw per-page results, including which pages the lane declined and why: [native-pages-66.json](../measurements/native-pages-66.json).

## Fast lane, real pages

The fixture corpus is all pages written for it, so it cannot say how the lane behaves on the open web. Eight public pages were run once each through Spindle's Chromium path and once through the lane, with the same two-field spec (`h1` and `p`). No retries, no selection after the fact.

| Result | Count |
| --- | --- |
| Answered by the lane | 6 |
| Answered by Chromium | 2 |
| Fields agreed where both answered | 6 of 6 |
| Failed in both engines | 0 |

Where the lane answered, it was between 2 and 9 times faster than the Chromium path on the same page: 108 against 955 ms on example.com, 224 against 947 ms on httpbin, 308 against 1,016 ms on Hacker News, 662 against 1,464 ms on sqlite.org, and 720 against 1,384 ms on MDN. The two pages Chromium answered both read layout.

Two findings changed the code. A field whose selector matches nothing used to make the lane decline; a browser returns null there, so the lane now returns null too and only declines for engine limits. And the lane used to spend its own fetch before declining, so a declined page cost more than going straight to Chromium: 2.7 s against 1.3 s on go.dev/doc. That cost is real and is not yet fixed.

One page, the Wikipedia article on QuickJS, first failed in both engines with `document navigated during capture`. The capture path treated any change of the page's address as a failure, and Wikipedia rewrites its own address with the history API without loading a new document. A change of address alone is now recorded as `url_changed_during_capture` instead of failing the capture; a real navigation is still blocked and still fails. That page now renders, and the lane declines it for a stated reason, because the page reads the wall clock. Two Chromium runs of it returned different values for one field, so it is not a stable reference and is reported as such rather than counted. [Per-page results](../measurements/real-pages-8.json).

## Fast lane, twelve public pages, later build

The eight-page public set was rerun after the style, form and timing work, with four more sites added. Same spec (`h1` and `p`), one run per engine per page, public URLs only.

| Result | Count |
| --- | --- |
| Answered by the lane | 9 of 12 |
| Answered by Chromium | 3 |
| Agreed where both answered | 12 of 12 |

The three Chromium answers were go.dev, python.org and danluu.com, all of which read layout. Where the lane answered it was faster on every page except one: lwn.net took 1,189 ms in the lane against 961 ms in Chromium, which is the cost of a cold lane start rather than a slow page, and the only page in the set where the browser path won outright.

[Per-page results](../measurements/real-pages-12.json).

## Where the lane's own time goes

The lane's fixed cost was measured directly rather than inferred from totals, on a 426-byte fixture, with the engine instrumented and the CLI's own timing phases.

| Phase | Cost |
| --- | ---: |
| Document fetch | 0.97 ms |
| Worker process spawn and JSON round trip | about 10 ms |
| Engine creation | 8 ms |
| Page work (parse, scripts, snapshot) | 1.2 ms |
| Field extraction | 0.013 ms |

Engine creation was 16.6 ms until two changes: the page shim is compiled to bytecode at build time instead of being parsed as source on every run, and the worker prepares one engine instead of 2 x GOMAXPROCS at startup. Both are in the build that produced the 270-page measurement.

What remains in engine creation is mostly the DOM library. The bundle is linkedom: a 26-byte entry file importing `parseHTML` from `linkedom/worker`, bundled to 191 KB of JavaScript and 651 KB of bytecode, and tree-shaking returns nothing because linkedom is a monolith. Bytecode loading scales with size: 21 KB loads in 0.12 ms, 651 KB in 5.7 ms. A DOM library under about 110 KB of bytecode would put creation near 1 ms.

## Cold and batch, against Blood on the same pages

Twenty corpus fixtures, same spec, same server, measured on one machine in sequence.

| Metric | Spindle | Blood |
| --- | ---: | ---: |
| Cold single page, one process per page | 21.66 ms | 6.20 ms |
| Batch, all twenty in one process | 8.71 ms/page | 2.21 ms/page |
| Corpus median, 270 pages, native lane | 21.66 ms | 6.76 ms |

Blood wins both. A batch figure of 3.4 ms per page against Blood's 7.7 that appeared in earlier internal notes is withdrawn: `spindle smart` and `spindle extract` never call the native lane, so that number did not come from this path, and `spindle native --batch` against `blood extract` with the same URLs gives the figures above.

The batch floor is engine creation, not page work: pages after the first settle at 5 to 8 ms, and the pool already builds the next engine while the current page runs, so it cannot overlap its way out. Beating Blood on either metric therefore means making the DOM library cheaper to instantiate, or reusing an engine across pages, which the current design does not do because the engine is left dirty after each page and the worker closes it.

## 278 pages on one machine

The whole corpus in one run, every binary on local disk and both engines alternating page by page. 2 vCPU Linux x86-64, Go 1.26.6, Node 22.24.0, Chrome 159.0.8154.58, and Blood Browser 0.1.3 from its official release, checked against its `SHA256SUMS`.

| Result | Value |
| --- | ---: |
| Pages | 278 |
| Answered by the native lane | 208 |
| Answered by Chromium | 70 |
| Wrong answers | 0 |
| Unstable Chromium reference | 3 |
| Reference suspect | 2 |
| Lane median, cold CLI | 22.89 ms |
| Blood median on the same pages | 5.21 ms |

Each page was captured twice by Chromium to confirm the reference was stable, answered three times by the lane and twice by Blood, and a lane answer only counted as correct when it matched the Chromium reference exactly after whitespace is squashed. The three pages whose Chromium reference was unstable (`dynamic-import`, `es-modules`, `xhr`) and the two where both engines agreed with each other but not with the reference (`fetch-missing`, `timers`) are left out of the correctness count rather than counted as passes.

Blood returned a different value from the reference on 13 of the 278 pages. Most are viewport-dependent: Blood's default viewport is 1280x720 where this run's reference is 1280x800, which shows up in `innerHeight`, the viewport constants and scroll positions. The rest are iframe content and image geometry. That is a configuration difference and not a claim that Blood reads those pages wrongly.

Batch, one process, 278 pages: **6.55 ms per page**. Blood has no batch command, so there is no matched figure here and none is claimed.

On a 60-page sample in the same session, three changes moved both numbers: the worker now starts before the document fetch so engine setup overlaps it, the worker keeps two prepared engines instead of one, and a field whose selector matches nothing now declines instead of returning a blank. Cold single page went from 19.95 to 19.16 ms and batch from 7.89 to 6.55 ms per page. Neither closes the gap to Blood, and nothing here claims it does: on this machine the cold path's fixed cost alone, process start plus fetch plus worker spawn, is about 5.2 ms, which is Blood's entire cold time.

The phase split for the lane is unchanged in shape: fetch 1.35 ms, worker spawn 0.9 ms, engine 9.5 ms of which 8.9 ms is DOM and shim bytecode, JSON round trip 4.1 ms, page work 2.4 ms and process start 3 ms. Engine creation is still what both metrics are made of, and the only way to move it is a cheaper DOM library.

## Fast lane, fifty-three public pages, 0.1.14

The widest open-web measurement so far. Fifty-three public pages, fetched once with the stylesheets they link, served over loopback with a probe script injected, and answered once by the lane. Each page's Chromium reference was captured twice and the page was dropped if the two runs disagreed; all 53 were stable. A lane answer counts only when every field matches the Chromium reference after whitespace is squashed. No retries and no selection after the fact.

| Result | Count |
| --- | --- |
| Pages measured | 53 |
| Answered by the lane | 29 |
| Declined, answered by Chromium | 24 |
| Lane answers that disagreed with Chromium | 0 |

The fixture corpus in the same build answers 209 of 278 pages with no disagreement.

The 24 declines, by stated reason:

| Reason | Pages |
| --- | ---: |
| Ran past the lane's 800 ms budget | 13 |
| Needs a module loader | 2 |
| A page script threw inside the lane's DOM | 2 |
| A stylesheet or script the fetch did not get | 3 |
| Needs layout the lane does not compute | 1 |
| A selector the lane does not match | 1 |
| Unclassified page error | 2 |

The budget is the honest limit of this build. The lane answers in under a second or hands the page to Chromium, and the pages it hands over are the heavy ones: BBC News needs about 1 s of engine time on this machine, and a news site's home page several times that. Where a page is over budget the lane declines rather than answering slowly, so the numbers above understate what the engine can read and state exactly what it will answer.

The three pages whose stylesheet or script did not arrive are declined on purpose. A browser renders without a missing stylesheet, but the lane cannot tell a missing file from one it failed to fetch, and answering from a page it only partly saw is how a reader gets a confident wrong answer.

Raw per-page results: [Per-page results](../measurements/real-pages-53.json).

## Setup cost against document size, 29 December

The lane builds the document into its DOM before any page script runs, and that build is what a large page spends its budget on. Measured on the 0.1.14 build with the setup call timed directly, one document per run, on the same 2 vCPU Linux machine:

| Document | Setup time |
| --- | ---: |
| 1.1 KB | 4.1 ms |
| 10.5 KB | 23.1 ms |
| 52 KB | 99.4 ms |
| 100 KB | 158 ms |
| 300 KB | 699 ms |
| 600 KB | 1,113 ms |
| 1,000 KB | 1,227 ms |

That is roughly 1.2 to 2.3 ms per kilobyte, so a document past about 350 KB cannot finish setup inside the 800 ms budget, and the budget is then spent declining a page the lane could not answer. The lane now declines a document larger than 512 KB before building it, which is above the measured crossover so no page that could finish is turned away. On the same pages, before and after that change, the lane's own time to decline:

| Page | Document | Before | After |
| --- | ---: | ---: | ---: |
| BBC News | 1,016 KB | 2,044 ms and 1,991 ms | 1,219 ms and 912 ms |
| The Guardian UK | 1,812 KB | 966 ms and 964 ms | 183 ms and 164 ms |
| Engadget | 103 KB | 406 ms and 347 ms | 360 ms and 531 ms |

Two runs each, alternating, page fetched once and served over loopback. The small page is unchanged, which is the expected result: the guard only applies past 512 KB. The remaining time on the two large pages is the fetch, the Go-side parse and the re-render that happen before setup, not the engine.

The 278-page fixture corpus is unchanged by the guard: 205 answered, 73 declined, and every answer identical to the previous build apart from the loopback port a page embeds in its own answer.

## Building the document from the parser's tree, 29 December

The lane parses the document in Go and then used to hand the markup to the page shim, which parsed it again in JavaScript. From 32 KB up, the shim now takes the tree the Go parser already produced, as a flat token stream, and builds its nodes from that. Below 32 KB the markup path stays: the stream costs a little on both sides of the pipe, and a small document parses in JavaScript in less time than that costs. The markup path also stays in the code as the reference the stream is measured against.

The 32 KB cut keeps the fixture corpus on the path it was measured on: 278 pages, 205 answered, 73 declined, median 5.81 ms per page before and 5.87 ms after, which is inside run-to-run noise, with every answer identical.

Document setup, same machine, one document per run, alternating:

| Document | Markup path | Tree path |
| --- | ---: | ---: |
| 97 KB | 235 ms and 226 ms | 161 ms and 170 ms |
| 292 KB | 781 ms and 799 ms | 665 ms and 676 ms |

Real pages decline before their scripts for missing subresources, so their answers do not move; what changes is how much of the budget the setup spends. On the same pages the lane's time to decline went from 415 to 294 ms, 320 to 211 ms, 348 to 257 ms, 209 to 152 ms and 201 to 170 ms.

The 278-page fixture corpus is unchanged: 205 answered, 73 declined, and after normalising the loopback port every page returns the same text, title, links and fields on both paths.

## One engine at startup, the second after the first page, 29 December

The worker used to prepare two engines as soon as it started. On a cold single page that second engine only competes with the first for the same CPUs, and the page cannot be answered until the first is ready. The worker now prepares one engine, answers the first page, and starts the second filler once that reply is written, which is what keeps a batch pipelined.

Cold CLI, four fixture pages, alternating, twenty-four runs each:

| Build | Median | Best |
| --- | ---: | ---: |
| Two engines prepared at startup | 25.11 ms | 22.62 ms |
| One, then the second after the first page | 21.84 ms | 19.59 ms |

The 278-page corpus is unchanged: 205 answered, 73 declined, median 5.78 ms per page in one batch process (5.87 ms before), and every answer identical.
