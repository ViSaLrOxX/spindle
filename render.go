package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const browserLimit = 4 << 20

type renderOptions struct {
	URL             string   `json:"url"`
	Bridge          string   `json:"bridge"`
	Token           string   `json:"token"`
	Wait            string   `json:"wait"`
	Timeout         int64    `json:"timeout_ms"`
	Screenshot      string   `json:"screenshot,omitempty"`
	PDF             string   `json:"pdf,omitempty"`
	ReadyAt         string   `json:"ready_at,omitempty"`
	ReadyState      string   `json:"ready_state,omitempty"`
	ViewportWidth   int      `json:"viewport_width"`
	ViewportHeight  int      `json:"viewport_height"`
	MaxDOMBytes     int      `json:"max_dom_bytes"`
	Timings         bool     `json:"timings,omitempty"`
	ResourceOrigins []string `json:"resource_origins,omitempty"`
}

type browserEnvelope struct {
	URL                     string             `json:"url"`
	HTML                    string             `json:"html"`
	Engine                  string             `json:"engine"`
	Status                  int                `json:"status"`
	Served                  int                `json:"requests_served"`
	Blocked                 int                `json:"requests_blocked"`
	ObservedAt              string             `json:"observed_at"`
	ScreenshotAt            string             `json:"screenshot_at,omitempty"`
	PDFAt                   string             `json:"pdf_at,omitempty"`
	DOMChangedDuringExport  bool               `json:"dom_changed_during_export,omitempty"`
	URLChangedDuringCapture bool               `json:"url_changed_during_capture,omitempty"`
	Timings                 map[string]float64 `json:"timings_ms,omitempty"`
}

type renderReport struct {
	Snapshot                snapshot           `json:"snapshot"`
	Browser                 string             `json:"browser"`
	RequestsServed          int                `json:"requests_served"`
	RequestsBlocked         int                `json:"requests_blocked"`
	Screenshot              string             `json:"screenshot,omitempty"`
	PDF                     string             `json:"pdf,omitempty"`
	HTMLOutput              string             `json:"html_output,omitempty"`
	ObservedAt              string             `json:"observed_at"`
	ScreenshotAt            string             `json:"screenshot_at,omitempty"`
	PDFAt                   string             `json:"pdf_at,omitempty"`
	DOMChangedDuringExport  bool               `json:"dom_changed_during_export,omitempty"`
	URLChangedDuringCapture bool               `json:"url_changed_during_capture,omitempty"`
	Timings                 map[string]float64 `json:"timings_ms,omitempty"`
}

type diff struct {
	Static                snapshot     `json:"static"`
	Rendered              renderReport `json:"rendered"`
	TitleChanged          bool         `json:"title_changed"`
	TitleMayBeIncomplete  bool         `json:"title_may_be_incomplete"`
	TextChanged           bool         `json:"text_changed"`
	ChangedFields         []string     `json:"changed_fields"`
	AddedLinks            []link       `json:"added_links"`
	RemovedLinks          []link       `json:"removed_links"`
	LinksMayBeIncomplete  bool         `json:"links_may_be_incomplete"`
	TextMayBeIncomplete   bool         `json:"text_may_be_incomplete"`
	FieldsMayBeIncomplete []string     `json:"fields_may_be_incomplete"`
	LinkLabelChanges      []labelDelta `json:"link_label_changes"`
}

type bufferLimit struct {
	buffer bytes.Buffer
	limit  int
}

func (b *bufferLimit) Write(p []byte) (int, error) {
	if len(p) > b.limit-b.buffer.Len() {
		return 0, errors.New("browser protocol output limit exceeded")
	}
	return b.buffer.Write(p)
}

type downloadBudget struct {
	mu       sync.Mutex
	left     int64
	inFlight int
	changed  chan struct{}
}

func (b *downloadBudget) reserve(ctx context.Context, size int64) (int64, error) {
	for {
		if err := ctx.Err(); err != nil {
			return 0, err
		}
		b.mu.Lock()
		if b.left >= size || b.inFlight == 0 {
			held := min(size, b.left)
			if held > 0 {
				b.left -= held
				b.inFlight++
			}
			b.mu.Unlock()
			return held, nil
		}
		changed := b.changed
		b.mu.Unlock()
		select {
		case <-changed:
		case <-ctx.Done():
			return 0, ctx.Err()
		}
	}
}

func (b *downloadBudget) settle(held, used int64) {
	if held <= 0 {
		return
	}
	b.mu.Lock()
	b.left += held - min(used, held)
	b.inFlight--
	close(b.changed)
	b.changed = make(chan struct{})
	b.mu.Unlock()
}

func bridge(ctx context.Context, f *fetcher, initial *response, token string, resources []*url.URL) (string, func(), error) {
	ln, err := loopbackListen(0)
	if err != nil {
		return "", nil, err
	}
	count := atomic.Int32{}
	firstDocument := atomic.Bool{}
	budget := downloadBudget{left: 16 << 20, changed: make(chan struct{})}
	sem := make(chan struct{}, 8)
	s := &http.Server{
		ReadHeaderTimeout: time.Second, ReadTimeout: 5 * time.Second, WriteTimeout: 20 * time.Second, IdleTimeout: 5 * time.Second,
		MaxHeaderBytes: 8192,
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !localHost(r) || r.Header.Get("Origin") != "" || subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+token)) != 1 {
				http.Error(w, "forbidden", 403)
				return
			}
			if r.URL.Path != "/resource" || r.Method != http.MethodPost || !onlyJSON(r) {
				http.Error(w, "bad request", 400)
				return
			}
			if count.Add(1) > 128 {
				http.Error(w, "request limit reached", 429)
				return
			}
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
			case <-ctx.Done():
				http.Error(w, "timed out", 504)
				return
			case <-r.Context().Done():
				return
			}
			var request struct {
				URL        string `json:"url"`
				Navigation bool   `json:"navigation"`
				Initial    bool   `json:"initial"`
			}
			if err := readJSON(http.MaxBytesReader(w, r.Body, 16*1024), &request); err != nil {
				http.Error(w, "bad request", 400)
				return
			}
			u, err := checkedURL(request.URL, f.allowLoopback)
			if err != nil {
				http.Error(w, "invalid destination", 400)
				return
			}
			permitted := sameOrigin(initial.url, u)
			if !permitted && !request.Navigation {
				for _, origin := range resources {
					if sameOrigin(origin, u) {
						permitted = true
						break
					}
				}
			}
			if !permitted {
				http.Error(w, "origin blocked", 403)
				return
			}
			res := initial
			initialCapture := request.Initial && request.Navigation && u.String() == initial.url.String() && firstDocument.CompareAndSwap(false, true)
			if request.Initial && !initialCapture {
				http.Error(w, "initial document identity differs", 409)
				return
			}
			if !initialCapture {
				held, e := budget.reserve(r.Context(), f.maxBody)
				if e != nil {
					http.Error(w, "resource deadline exceeded", 504)
					return
				}
				if held == 0 {
					http.Error(w, "total download limit reached", 429)
					return
				}
				bounded := *f
				bounded.maxBody = held
				var used int64
				res, used, err = bounded.getMeasured(r.Context(), u.String(), u, false)
				budget.settle(held, used)
				if err != nil {
					http.Error(w, "upstream request failed", 502)
					return
				}
			} else {
				size := int64(len(res.body))
				held, e := budget.reserve(r.Context(), size)
				if e != nil {
					http.Error(w, "resource deadline exceeded", 504)
					return
				}
				if held != size {
					budget.settle(held, 0)
					http.Error(w, "total download limit reached", 429)
					return
				}
				budget.settle(held, size)
			}
			encoded := map[string]any{"status": res.status, "body": res.body, "headers": map[string]string{}}
			headers := encoded["headers"].(map[string]string)
			for _, k := range []string{"Content-Type", "Content-Security-Policy", "Content-Security-Policy-Report-Only", "Cross-Origin-Embedder-Policy", "Cross-Origin-Opener-Policy", "Cross-Origin-Resource-Policy", "Referrer-Policy", "Permissions-Policy", "X-Content-Type-Options", "X-Frame-Options", "Access-Control-Allow-Origin", "Access-Control-Expose-Headers", "Location"} {
				if values := res.header.Values(k); len(values) > 0 {
					headers[strings.ToLower(k)] = strings.Join(values, ", ")
				}
			}
			if res.status >= 300 && res.status < 400 {
				http.Error(w, "resource redirects disabled", 502)
				return
			}
			safeJSON(w, 200, encoded)
		}),
	}
	s.BaseContext = func(net.Listener) context.Context { return ctx }
	go func() { _ = s.Serve(ln) }()
	return "http://" + ln.Addr().String() + "/resource", func() { _ = s.Close() }, nil
}

func renderScript() (string, error) {
	if s := os.Getenv("SPINDLE_RENDER_SCRIPT"); s != "" {
		if !filepath.IsAbs(s) {
			return "", errors.New("SPINDLE_RENDER_SCRIPT must be an absolute path")
		}
		return s, nil
	}
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	if resolved, e := filepath.EvalSymlinks(exe); e == nil {
		exe = resolved
	}
	path := filepath.Join(filepath.Dir(exe), "browser", "render.mjs")
	if _, err := os.Stat(path); err != nil {
		return "", errors.New("browser helper not found; use spindle.sh or set the absolute SPINDLE_RENDER_SCRIPT path")
	}
	return path, nil
}

func rendererEnvironment() []string {
	selected := []string{}
	for _, k := range []string{"PATH", "HOME", "USERPROFILE", "SystemRoot", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "CHROME_BIN", "PLAYWRIGHT_BROWSERS_PATH"} {
		if value, set := os.LookupEnv(k); set {
			selected = append(selected, k+"="+value)
		}
	}
	return selected
}

func reserveOutput(path string, data []byte) error {
	if path == "" {
		return nil
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	_, err = file.Write(data)
	closeErr := file.Close()
	if err != nil || closeErr != nil {
		_ = os.Remove(path)
	}
	return errors.Join(err, closeErr)
}

type multiFlag []string

func (f *multiFlag) String() string { return strings.Join(*f, ",") }
func (f *multiFlag) Set(v string) error {
	if len(*f) >= 16 {
		return errors.New("too many values")
	}
	*f = append(*f, v)
	return nil
}

func allowedOrigins(values []string, loopback bool) ([]*url.URL, error) {
	origins := make([]*url.URL, 0, len(values))
	for _, v := range values {
		origin, err := checkedURL(v, loopback)
		if err != nil || (origin.Path != "" && origin.Path != "/") || origin.RawQuery != "" || origin.ForceQuery || strings.Contains(v, "#") {
			return nil, fmt.Errorf("not a permitted origin: %s", v)
		}
		origin.Path = ""
		origin.RawPath = ""
		origins = append(origins, origin)
	}
	return origins, nil
}

type captureRoutine func(context.Context, renderOptions) (browserEnvelope, error)

func captureDocument(ctx context.Context, initial *response, f *fetcher, options renderOptions, resources []*url.URL, runner captureRoutine) (*response, browserEnvelope, error) {
	token := rand.Text()
	bridgeURL, close, err := bridge(ctx, f, initial, token, resources)
	if err != nil {
		return nil, browserEnvelope{}, err
	}
	defer close()
	options.URL = initial.url.String()
	options.Bridge = bridgeURL
	options.Token = token
	options.MaxDOMBytes = browserLimit
	for _, u := range resources {
		options.ResourceOrigins = append(options.ResourceOrigins, u.String())
	}
	if deadline, ok := ctx.Deadline(); ok {
		options.Timeout = max(1, time.Until(deadline).Milliseconds())
	}
	message, err := runner(ctx, options)
	if err != nil {
		return nil, browserEnvelope{}, err
	}
	actual, err := checkedURL(message.URL, f.allowLoopback)
	if err != nil || !sameOrigin(initial.url, actual) || len(message.HTML) > browserLimit || message.Status < 200 || message.Status >= 300 {
		return nil, browserEnvelope{}, errors.New("renderer returned an invalid document")
	}
	page := &response{url: actual, status: message.Status, header: http.Header{"Content-Type": []string{"text/html; charset=utf-8"}}, body: []byte(message.HTML)}
	return page, message, nil
}

type renderedFields struct {
	fields  map[string]any
	limits  []string
	url     string
	browser string
}

func captureFields(ctx context.Context, initial *response, f *fetcher, rules []rule, options renderOptions, resources []*url.URL, runner captureRoutine) (renderedFields, error) {
	page, message, err := captureDocument(ctx, initial, f, options, resources, runner)
	if err != nil {
		return renderedFields{}, err
	}
	doc, err := parseRenderedPage(ctx, page)
	if err != nil {
		return renderedFields{}, err
	}
	fields, limits, err := extractWithLimits(ctx, doc, rules)
	if err == nil {
		err = ctx.Err()
	}
	return renderedFields{fields: fields, limits: limits, url: page.url.String(), browser: message.Engine}, err
}

func renderedPage(ctx context.Context, initial *response, f *fetcher, rules []rule, options renderOptions, resources []*url.URL, runner captureRoutine) (renderReport, *response, error) {
	page, message, err := captureDocument(ctx, initial, f, options, resources, runner)
	if err != nil {
		return renderReport{}, nil, err
	}
	view, err := collectWithContext(ctx, page, "rendered", rules)
	if err != nil {
		return renderReport{}, nil, err
	}
	result := renderReport{Snapshot: view, Browser: message.Engine, RequestsServed: message.Served, RequestsBlocked: message.Blocked, ObservedAt: message.ObservedAt, ScreenshotAt: message.ScreenshotAt, PDFAt: message.PDFAt, DOMChangedDuringExport: message.DOMChangedDuringExport, Timings: message.Timings}
	return result, page, nil
}

func validReady(selector, state string) bool {
	return len(selector) <= 256 && (state == "visible" || (selector != "" && state == "attached"))
}

func compileCacheDirectory(path string) (string, error) {
	if path == "" {
		return "", nil
	}
	absolute, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	info, err := os.Lstat(absolute)
	if err != nil {
		return "", fmt.Errorf("compile cache directory: %w", err)
	}
	owner, ok := info.Sys().(*syscall.Stat_t)
	if !info.IsDir() || info.Mode().Perm() != 0700 || !ok || int(owner.Uid) != os.Getuid() {
		return "", errors.New("compile cache must be a directory owned by you with mode 0700, not a link")
	}
	return absolute, nil
}

func elapsedMilliseconds(d time.Duration) float64 {
	return float64(d.Microseconds()) / 1000
}

func renderCLI(ctx context.Context, verb string, args []string) error {
	flags := flag.NewFlagSet(verb, flag.ContinueOnError)
	timings := flags.Bool("timings", false, "report timing phases in milliseconds")
	compileCache := flags.String("compile-cache", "", "reuse Node module compilation in an existing private directory")
	spec := flags.String("spec", "{}", "JSON object mapping field names to CSS selectors")
	screenshot := flags.String("screenshot", "", "write viewport screenshot PNG to a new file")
	pdf := flags.String("pdf", "", "write a PDF to a new file")
	htmlOut := flags.String("html-out", "", "write rendered HTML to a new file")
	wait := flags.String("wait", "load", "capture at load or domcontentloaded")
	readyAt := flags.String("ready", "", "wait for a CSS selector after navigation")
	readyState := flags.String("ready-state", "visible", "selector readiness: visible or attached")
	width := flags.Int("width", 1280, "viewport width")
	height := flags.Int("height", 800, "viewport height")
	timeout := flags.Duration("timeout", 20*time.Second, "total capture deadline")
	loopback := flags.Bool("allow-loopback", false, "also permit local fixture destinations")
	nativeFirst := flags.Bool("native", false, "answer with the embedded engine when it can, and fall back to the browser when it cannot")
	var resourceFlags multiFlag
	flags.Var(&resourceFlags, "resource-origin", "permit GET subresources from this exact additional origin (repeatable)")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if *nativeFirst && (verb == "compare" || *screenshot != "" || *pdf != "") {
		return errors.New("the native lane answers fields only; drop --native for compare, screenshots or PDFs")
	}
	if flags.NArg() != 1 || !slices.Contains([]string{"load", "domcontentloaded"}, *wait) || !validReady(*readyAt, *readyState) || len(*spec) > 32768 || *timeout < time.Second || *timeout > time.Minute || *width < 320 || *width > 1920 || *height < 200 || *height > 1200 {
		return errors.New("invalid render settings; supply one URL after the options")
	}
	var fields map[string]string
	if err := readJSON(strings.NewReader(*spec), &fields); err != nil {
		return err
	}
	rules, err := compileSpec(fields)
	if err != nil {
		return err
	}
	resources, err := allowedOrigins(resourceFlags, *loopback)
	if err != nil {
		return err
	}
	paths := map[string]bool{}
	for _, p := range []string{*screenshot, *pdf, *htmlOut} {
		if p == "" {
			continue
		}
		abs, e := filepath.Abs(p)
		if e != nil {
			return e
		}
		if paths[abs] {
			return errors.New("output paths must be distinct")
		}
		paths[abs] = true
		if _, err := os.Lstat(abs); !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("output already exists or cannot be checked: %s", p)
		}
	}
	ctx, cancel := context.WithTimeout(ctx, *timeout)
	defer cancel()
	if _, err := checkedURL(flags.Arg(0), *loopback); err != nil {
		return err
	}
	started := time.Now()
	cache, err := compileCacheDirectory(*compileCache)
	if err != nil {
		return err
	}
	f := newFetcher(*loopback, staticLimit)
	var initial *response
	var fetchElapsed time.Duration
	var laneTimingsKept map[string]float64
	if *nativeFirst {
		if early, err := lane(*timeout); err == nil {
			early.warm()
		}
		fetchStarted := time.Now()
		initial, err = f.get(ctx, flags.Arg(0), nil, true)
		fetchElapsed = time.Since(fetchStarted)
		if err != nil {
			return err
		}
		if err := initial.isHTML(); err != nil {
			return err
		}
		markup, ok, laneTimings := nativeAnswer(ctx, f, initial, flags.Arg(0), fields, *timeout)
		laneTimingsKept = laneTimings
		if ok {
			rendered := &response{url: initial.url, status: initial.status, header: initial.header, body: []byte(markup)}
			view, err := collectWithContext(ctx, rendered, "rendered", rules)
			if err != nil {
				return err
			}
			answer := renderReport{Snapshot: view, Browser: "native"}
			if *timings {
				answer.Timings = map[string]float64{"document_fetch": elapsedMilliseconds(fetchElapsed), "go_to_snapshot": elapsedMilliseconds(time.Since(started))}
				for name, value := range laneTimingsKept {
					answer.Timings[name] = value
				}
			}
			if *htmlOut != "" {
				if err := reserveOutput(*htmlOut, []byte(markup)); err != nil {
					return err
				}
			}
			return json.NewEncoder(os.Stdout).Encode(answer)
		}
	}
	worker, err := startWorker(ctx, *timeout, false, cache)
	if err != nil {
		return err
	}
	defer worker.close()
	if initial == nil {
		fetchStarted := time.Now()
		initial, err = f.get(ctx, flags.Arg(0), nil, true)
		fetchElapsed = time.Since(fetchStarted)
		if err != nil {
			return err
		}
	}
	if err := initial.isHTML(); err != nil {
		return err
	}
	temp, err := os.MkdirTemp("", "spindle-render-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(temp)
	render := renderOptions{Wait: *wait, ReadyAt: *readyAt, ReadyState: *readyState, ViewportWidth: *width, ViewportHeight: *height, Timings: *timings}
	if *screenshot != "" {
		render.Screenshot = filepath.Join(temp, "capture.png")
	}
	if *pdf != "" {
		render.PDF = filepath.Join(temp, "capture.pdf")
	}
	result, page, err := renderedPage(ctx, initial, f, rules, render, resources, worker.capture)
	if err != nil {
		return err
	}
	if *timings {
		if result.Timings == nil {
			result.Timings = make(map[string]float64)
		}
		result.Timings["document_fetch"] = elapsedMilliseconds(fetchElapsed)
		result.Timings["go_to_snapshot"] = elapsedMilliseconds(time.Since(started))
		for name, value := range laneTimingsKept {
			result.Timings[name] = value
		}
	}
	result.Screenshot = *screenshot
	result.PDF = *pdf
	result.HTMLOutput = *htmlOut
	view := result.Snapshot
	var output any = result
	if verb == "compare" {
		static, err := collectWithContext(ctx, initial, "static", rules)
		if err != nil {
			return err
		}
		changed := make([]string, 0)
		for _, field := range rules {
			if static.Fields[field.key] != view.Fields[field.key] {
				changed = append(changed, field.key)
			}
		}
		output = diff{Static: static, Rendered: result, TitleChanged: static.Title != view.Title, TitleMayBeIncomplete: static.TitleTruncated || view.TitleTruncated, TextChanged: static.Text != view.Text, ChangedFields: changed, AddedLinks: addedLinks(static.Links, view.Links), RemovedLinks: addedLinks(view.Links, static.Links), LinksMayBeIncomplete: incompleteLinks(static) || incompleteLinks(view), TextMayBeIncomplete: static.TextTruncated || view.TextTruncated, FieldsMayBeIncomplete: mergeFieldLimits(static, view), LinkLabelChanges: labelChanges(static.Links, view.Links)}
	}
	created := make([]string, 0, 3)
	commit := false
	defer func() {
		if !commit {
			for _, p := range created {
				_ = os.Remove(p)
			}
		}
	}()
	for _, files := range [][2]string{{*screenshot, render.Screenshot}, {*pdf, render.PDF}, {*htmlOut, ""}} {
		if files[0] == "" {
			continue
		}
		data := page.body
		if files[1] != "" {
			file, e := os.Open(files[1])
			if e != nil {
				return e
			}
			data, err = io.ReadAll(io.LimitReader(file, 16<<20+1))
			_ = file.Close()
			if err != nil {
				return err
			}
			if len(data) > 16<<20 {
				return errors.New("rendered file limit exceeded")
			}
		}
		if err := reserveOutput(files[0], data); err != nil {
			return err
		}
		created = append(created, files[0])
	}
	if err := json.NewEncoder(os.Stdout).Encode(output); err != nil {
		return err
	}
	commit = true
	return nil
}
