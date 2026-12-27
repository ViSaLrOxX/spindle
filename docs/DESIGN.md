# Design notes

## Blood Browser is the comparison, not the engine

The [public repository](https://github.com/context-dot-dev/blood-browser) was reviewed at `7de0bf2d81da4c5505af7010505c4ca4ab850599`, also the tag for [Blood Browser 0.1.3](https://github.com/context-dot-dev/blood-browser/releases/tag/v0.1.3). The reachable public history in that clone had 524 commits across refs, 275 ancestors of the tag including it, and 110 entries along the main first-parent line. The tree contained 2,911 tracked files (40,733,493 bytes), of which 1,637 had a `.blood` suffix. Inventory and history were traversed; the implementation review followed the critical paths below. That is not a claim that every source line and fixture was audited.

| Area | Main paths and observations |
|---|---|
| Front end | `pkg/app`: CLI, HTTP job parsing and worker pools, DevTools/BiDi, WebDriver, MCP and agent integrations. The released HTTP service reuses warm page processes, has capacity limits and can recycle them. |
| Web runtime | `pkg/engine/web` coordinates document navigation, host bindings, event and task queues, workers and other web APIs. `pkg/engine/js` contains parsing, the interpreter, bytecode, caches and call paths that compile lazy bodies on demand. |
| Core page | `pkg/base`, `pkg/dom`, `pkg/html`, `pkg/css`: IDs and atoms, compact arena DOM, encoding/tokenizing/tree building, selector parsing and cascade. The DOM keeps parent and sibling indexes and cached child counts. |
| Visual pipeline | `pkg/layout`, `pkg/fonts`, `pkg/paint`, `pkg/raster`, `pkg/print`, `pkg/avif` and `pkg/webgl` provide structured layout and graphics and printing. Visual work can be deferred when the requested operation only needs text or markup. |
| Data and I/O | `pkg/extract` produces selectors, readable text, Markdown, links and metadata. The engine's `pkg/net` boundary carries messages to the host-capable `pkg/netio` side. A page or reachable popup group gets a process, not each frame. |
| Verification and distribution | `tests`, `bench`, `tools`, `packaging`, `.github` and `apps` cover conformance, performance controls, upstream adapters, build/release plumbing, language wrappers and the website. |

The initial public import in the tag ancestry is `e10f752` (0.1.1). The subsequent main history includes process/automation work, Document and CDP fixes, broader platform coverage, benchmark controls, a Windows CLI release, and targeted speed work. Examples: `804367e` adds the Windows x64 CLI release, `22c7cef` avoids detached DOM work invalidating layout, `c38149f` takes a shortcut for independent unwrapped rows, `43868a7` folds adjacent Wasm operands, `b853e7f` handles overlapping macOS CDP commands, and `a4840bc` adds traces and page checkpoints. The 0.1.1-to-0.1.3 tree diff changes 454 files; 0.1.2-to-0.1.3 changes 53. Side branches are history, not evidence that a change shipped.

The [architecture notes](https://github.com/context-dot-dev/blood-browser/blob/main/docs/ARCHITECTURE.md) explain why the result is compact: capability-separated I/O, indexes instead of native object pointers, warm isolated page groups, on-demand JS and layout, and extraction without paint. The [upstream benchmarks](https://github.com/context-dot-dev/blood-browser/blob/main/docs/BENCHMARKS.md) used 0.1.1 for the headline Chromium comparison. Their [conformance report](https://github.com/context-dot-dev/blood-browser/blob/main/docs/CONFORMANCE.md) reports 15,399/21,686 testharness files on a specified WPT selection at `29e1a69`, and separate reftest, crash, language and automation results. None is a measurement of this release of Spindle.

## Spindle takes a narrower route

1. The static path uses Go's HTTP stack, the `x/net/html` HTML5 parser and Cascadia selectors. It stops at HTML and extraction. It doesn't create a page process, context, style tree or JS runtime.
2. If Chromium is requested, Spindle first fetches the document and checks it. A local broker serves that fetch and reads allowed resources; a sandboxed Chromium context handles JavaScript, layout and capture. Chrome handles the browser engine, not the Go code. Every render has a fresh context. `smart` reuses its Chromium process across render fallbacks without keeping that context.
3. The `compare` path uses the same initial HTML in both branches. This avoids fetching the page twice and then attributing a server-side update to JS. Text and field extraction is a common DOM pass. The JSON distinguishes the initial response hash from the rendered DOM hash and reports when text or links were truncated.
4. Requests are local-tool operations, without a shared login profile, upload capability or form submission. The fetcher checks destinations and redirects, limits reads and doesn't pick up ambient proxy variables. Chrome subresources are restricted to approved origins and passed through the broker. The per-capture decoded payload budget charges bytes actually read, with up to one extra byte per oversized response to detect the limit. Requests can wait for in-flight reservations to settle, subject to the capture deadline. These are intentionally narrow behavior controls, not an assertion that the prototype is an isolation product.

## Alternatives

- **Replace Blood's engine.** A from-scratch HTML, layout, graphics and JavaScript stack would be a separate long project. Nothing about the static gains requires replacing it, and the released prototype doesn't pretend to.
- **Always use Chromium.** This works for more JS and CSS but spends browser startup and memory on pages whose required fields are present in the original response. The cold dynamic benchmark demonstrates that startup cost here.
- **Auto-detect JavaScript-heavy pages by framework tags.** A script tag doesn't establish that a particular field needs rendering. Required fields give the caller a clear rule, while `render` is available when the rule is insufficient.
- **Reuse one browser context.** It would save setup time but risk cookies, storage and page state between jobs. Keeping the browser process, not the context, is the chosen compromise. See the cold and static results before choosing a default for a workload.

The static path is a different trade-off from Blood's real browser path. The point is to win when reading regular HTML is enough, and to make the decision to render visible and testable.

## Starting and reusing Chromium

An explicit `render` or `compare` needs Chrome even if the source already has the requested fields. Start the verified browser while the Go client fetches the initial document, but do not pass the document into the capture context until startup and the Linux sandbox check finish. This hides the document wait when the origin is slower than Chrome startup. It cannot make a zero-delay page start faster, and `smart` still does no browser work when static fields suffice.

`serve --render` keeps one Chromium process alive for repeated extraction. It holds a separate render lane from the static handlers, returns 503 rather than silently queueing extra browser work, and gives each capture a fresh context. The default remains static-only. The alternatives were a browser per request, which pays startup each time, or a shared context, which risks leaking storage between jobs. The HTTP interface deliberately omits file writes and extra resource origins; the explicit CLI owns those choices.

The optional spare is a blank page in a new context, prepared after the preceding context closes. It has no target URL or prior page state. Install the next job's routing and constraints before visiting its page. An unused spare closes after 30 seconds. This keeps the one-capture limit and browser isolation. Keeping the old context would retain page state; preparing several would spend extra memory without a measured need.

## Cold process timing

Record the initial document fetch separately from helper startup, Chromium launch, the Linux sandbox probe, page setup and rendering. The browser still has to pass the sandbox probe before it can load a target. We tried preparing the first capture context in parallel with the probe. Work contended during startup and the scripted fixture got slower in that experiment, so it did not ship.

The optional Node module cache saves compilation work between fresh CLI processes, without keeping any browser process or page data alive. It is off by default and requires an existing private directory chosen by the caller. This deliberately distinguishes a populated module cache from a first install. Keeping a live Chromium process remains a different, opt-in workflow.


## Ordered batch work

`smart` starts up to `--workers` static reads in a group, then consumes their results in input order. Each static read has one place to store its result, so completing out of order never stalls the sender. The active row can start one browser render while later static reads are still in flight. The next group waits for this one to finish. On cancellation or output error, pending static reads in the group are cancelled. There is still at most one browser render at a time, and browsers are not started speculatively for static-only batches.

A fully unordered scheduler could use more idle time but would either change row order or need a larger reorder buffer. This version keeps the batch contract and changes only when work for the next ordered row starts.


## Output-directed extraction and engine boundaries

The field-only Chromium paths do not build page text, link lists or a digest they cannot return. Both still validate and parse the captured document using the same code. Full `render` and `compare` commands still produce full snapshots and exports when requested.

A separate module runs pages in QuickJS with a JavaScript DOM library. It is linked into Spindle behind `render --native` and the `native` command. The host checks every response against the bundled copy; the Linux worker runs in its own user, network, IPC and mount namespaces, does not fetch URLs, read the host filesystem or inherit its environment, and asks the parent for every script, stylesheet or fetch the page needs. The parent applies the same URL policy it applies to the browser, and the worker refuses to start without its sandbox marker.

A page that reaches something the engine lacks stops with an error instead of returning fields, and the caller falls back to Chromium. Declining is the design, not a failure: the lane answers when it can reproduce the page's own logic, and hands over whenever the answer would depend on something it does not model. It declines on a clock read after a timer fired, on layout it does not compute, on a script it could not fetch, on a size only the viewport decides, and on a stylesheet that arrived with a type a browser would refuse. That list is incomplete by nature, so the corpus is the real measure: 61 of 63 pages answered, none wrong, with the remainder answered by Chromium.

The larger question remains fidelity rather than interpreter latency. Layout answers, Web APIs, resource budgets and the tested fallback are what decide whether a page can be answered here, and each one added to the lane narrows the set of pages that decline.

The larger question is fidelity, not interpreter latency. A general lane needs script ordering, DOM semantics, async work, CSS and layout answers, Web APIs, resource budgets and a tested fallback. Chrome's standalone headless shell did not support our existing sandbox status page, so the test stopped at that check. The normal browser keeps its sandbox and behavior.
