package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"os"
	"os/signal"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const version = "0.1.13"
const staticLimit int64 = 2 << 20

type actionRequest struct {
	URL  string            `json:"url"`
	Spec map[string]string `json:"spec"`
}

type cliResult struct {
	URL   string `json:"url"`
	Data  any    `json:"data,omitempty"`
	Error string `json:"error,omitempty"`
}

func process(ctx context.Context, f *fetcher, verb string, raw string, rules []rule) (any, error) {
	r, err := f.get(ctx, raw, nil, true)
	if err != nil {
		return nil, err
	}
	if err := r.isHTML(); err != nil {
		return nil, err
	}
	switch verb {
	case "extract":
		doc, err := parsePageWithMode(ctx, r.body, r.header.Get("Content-Type"), false)
		if err != nil {
			return nil, err
		}
		fields, err := extract(ctx, doc, rules)
		if err == nil {
			err = ctx.Err()
		}
		return fields, err
	case "snapshot":
		return collectWithContext(ctx, r, "static", rules)
	case "html":
		return serialized(ctx, r)
	default:
		return nil, errors.New("unknown action")
	}
}

func safeJSON(w http.ResponseWriter, code int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(value)
}

func apiError(w http.ResponseWriter, code int, err error) {
	safeJSON(w, code, map[string]string{"error": err.Error()})
}

func onlyJSON(r *http.Request) bool {
	mt, _, e := mime.ParseMediaType(r.Header.Get("Content-Type"))
	return e == nil && mt == "application/json"
}

func readJSON(r io.Reader, value any) error {
	d := json.NewDecoder(r)
	d.DisallowUnknownFields()
	if err := d.Decode(value); err != nil {
		return err
	}
	if err := d.Decode(new(any)); !errors.Is(err, io.EOF) {
		return errors.New("expected one JSON object")
	}
	return nil
}

func loopbackListen(port int) (net.Listener, error) {
	return net.Listen("tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
}

func localHost(r *http.Request) bool {
	host := r.Host
	if h, _, e := net.SplitHostPort(host); e == nil {
		host = h
	}
	return host == "127.0.0.1" || strings.EqualFold(host, "localhost")
}

func handler(f *fetcher, active int, timeout time.Duration, renderer *residentRenderer) http.Handler {
	sem := make(chan struct{}, active)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !localHost(r) || r.Header.Get("Origin") != "" {
			apiError(w, 403, errors.New("local application clients only"))
			return
		}
		if r.URL.Path == "/health" && r.Method == http.MethodGet {
			safeJSON(w, 200, map[string]string{"status": "ok", "version": version})
			return
		}
		if r.URL.Path == "/v1/render-extract" && renderer != nil {
			serveRenderedFields(w, r, f, timeout, renderer)
			return
		}
		verb := strings.TrimPrefix(r.URL.Path, "/v1/")
		if r.URL.Path != "/v1/"+verb || !slices.Contains([]string{"extract", "snapshot", "html"}, verb) {
			apiError(w, 404, errors.New("unknown endpoint"))
			return
		}
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", "POST")
			apiError(w, 405, errors.New("use POST"))
			return
		}
		if !onlyJSON(r) {
			apiError(w, 415, errors.New("use application/json"))
			return
		}
		select {
		case sem <- struct{}{}:
			defer func() { <-sem }()
		default:
			w.Header().Set("Retry-After", "1")
			apiError(w, 503, errors.New("worker limit reached"))
			return
		}
		var input actionRequest
		if err := readJSON(http.MaxBytesReader(w, r.Body, 32*1024), &input); err != nil {
			apiError(w, 400, err)
			return
		}
		if _, err := checkedURL(input.URL, f.allowLoopback); err != nil {
			apiError(w, 400, err)
			return
		}
		rules, err := compileSpec(input.Spec)
		if err != nil {
			apiError(w, 400, err)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), timeout)
		defer cancel()
		v, err := process(ctx, f, verb, input.URL, rules)
		if err != nil {
			status := 502
			if errors.Is(err, context.DeadlineExceeded) {
				status = 504
			}
			apiError(w, status, err)
			return
		}
		if verb == "html" {
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.Header().Set("X-Content-Type-Options", "nosniff")
			w.Header().Set("Cache-Control", "no-store")
			_, _ = io.WriteString(w, v.(string))
			return
		}
		safeJSON(w, 200, v)
	})
}

type renderFieldsRequest struct {
	URL        string            `json:"url"`
	Spec       map[string]string `json:"spec"`
	Ready      string            `json:"ready,omitempty"`
	ReadyState string            `json:"ready_state,omitempty"`
}

func serveRenderedFields(w http.ResponseWriter, r *http.Request, f *fetcher, timeout time.Duration, renderer *residentRenderer) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", "POST")
		apiError(w, 405, errors.New("use POST"))
		return
	}
	if !onlyJSON(r) {
		apiError(w, 415, errors.New("use application/json"))
		return
	}
	var input renderFieldsRequest
	if err := readJSON(http.MaxBytesReader(w, r.Body, 32*1024), &input); err != nil {
		apiError(w, 400, err)
		return
	}
	if _, err := checkedURL(input.URL, f.allowLoopback); err != nil {
		apiError(w, 400, err)
		return
	}
	if input.ReadyState == "" {
		input.ReadyState = "visible"
	}
	if !validReady(input.Ready, input.ReadyState) {
		apiError(w, 400, errors.New("invalid readiness selector or state"))
		return
	}
	rules, err := compileSpec(input.Spec)
	if err != nil {
		apiError(w, 400, err)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), timeout)
	defer cancel()
	fields, err := renderer.extract(ctx, f, input.URL, rules, input.Ready, input.ReadyState)
	if err != nil {
		status := 502
		switch {
		case errors.Is(err, errRendererBusy):
			status = 503
			w.Header().Set("Retry-After", "1")
		case errors.Is(err, context.DeadlineExceeded):
			status = 504
		}
		apiError(w, status, err)
		return
	}
	safeJSON(w, 200, fields)
}

func serve(ctx context.Context, args []string) error {
	flags := flag.NewFlagSet("serve", flag.ContinueOnError)
	renderEnabled := flags.Bool("render", false, "enable a single resident Chromium extraction worker")
	renderSpare := flags.Bool("render-spare", false, "prepare a fresh blank Chromium context before a render job")
	port := flags.Int("port", 9227, "loopback port (0 picks a free port)")
	workers := flags.Int("workers", 8, "maximum active requests")
	timeout := flags.Duration("timeout", 15*time.Second, "total request deadline")
	loopback := flags.Bool("allow-loopback", false, "also permit local fixture destinations")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 || *port < 0 || *port > 65535 || *workers < 1 || *workers > 64 || *timeout < time.Millisecond || *timeout > time.Minute || (*renderEnabled && *timeout < time.Second) || (*renderSpare && !*renderEnabled) {
		return errors.New("invalid service settings")
	}
	ln, err := loopbackListen(*port)
	if err != nil {
		return err
	}
	defer ln.Close()
	var renderer *residentRenderer
	if *renderEnabled {
		renderer, err = newResidentRenderer(*timeout, *renderSpare)
		if err != nil {
			return err
		}
		defer renderer.close()
	}
	s := &http.Server{Handler: handler(newFetcher(*loopback, staticLimit), *workers, *timeout, renderer), ReadHeaderTimeout: 3 * time.Second, ReadTimeout: 8 * time.Second, WriteTimeout: *timeout + 10*time.Second, IdleTimeout: 20 * time.Second, MaxHeaderBytes: 32 * 1024}
	done := make(chan error, 1)
	go func() {
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		stopErr := s.Shutdown(shutdown)
		if stopErr != nil {
			_ = s.Close()
		}
		done <- stopErr
	}()
	fmt.Fprintln(os.Stderr, "spindle listening on", ln.Addr())
	err = s.Serve(ln)
	if errors.Is(err, http.ErrServerClosed) {
		return <-done
	}
	return err
}

func inputURLs(path string, initial []string) ([]string, error) {
	urls := append([]string(nil), initial...)
	if path == "" {
		return urls, nil
	}
	var input io.Reader = os.Stdin
	if path != "-" {
		f, e := os.Open(path)
		if e != nil {
			return nil, e
		}
		defer f.Close()
		input = f
	}
	sc := bufio.NewScanner(input)
	sc.Buffer(make([]byte, 2048), 8193)
	for sc.Scan() {
		if val := strings.TrimSpace(sc.Text()); val != "" {
			urls = append(urls, val)
		}
		if len(urls) > 100000 {
			return nil, errors.New("URL count exceeds 100,000")
		}
	}
	return urls, sc.Err()
}

func cli(ctx context.Context, verb string, args []string) (bool, error) {
	flags := flag.NewFlagSet(verb, flag.ContinueOnError)
	spec := flags.String("spec", "{}", "JSON object mapping field names to CSS selectors")
	input := flags.String("input", "", "one URL per line, or - for stdin")
	workers := flags.Int("workers", 4, "maximum concurrent URLs (ordered JSONL)")
	timeout := flags.Duration("timeout", 15*time.Second, "per-URL deadline")
	loopback := flags.Bool("allow-loopback", false, "also permit local fixture destinations")
	if err := flags.Parse(args); err != nil {
		return false, err
	}
	if *workers < 1 || *workers > 32 || *timeout < time.Millisecond || *timeout > time.Minute {
		return false, errors.New("invalid workers or timeout")
	}
	if len(*spec) > 32768 {
		return false, errors.New("spec limit exceeded")
	}
	var fields map[string]string
	if err := readJSON(strings.NewReader(*spec), &fields); err != nil {
		return false, err
	}
	rules, err := compileSpec(fields)
	if err != nil {
		return false, err
	}
	urls, err := inputURLs(*input, flags.Args())
	if err != nil {
		return false, err
	}
	if len(urls) == 0 || len(urls) > 100000 {
		return false, errors.New("supply 1 to 100,000 URLs")
	}
	f := newFetcher(*loopback, staticLimit)
	one := func(u string) (any, error) {
		c, cancel := context.WithTimeout(ctx, *timeout)
		defer cancel()
		return process(c, f, verb, u, rules)
	}
	enc := json.NewEncoder(os.Stdout)
	if len(urls) == 1 && *input == "" {
		d, e := one(urls[0])
		if e != nil {
			return false, e
		}
		if verb == "html" {
			_, e = fmt.Fprintln(os.Stdout, d)
			return false, e
		}
		return false, enc.Encode(d)
	}
	hadFailure := false
	for first := 0; first < len(urls); first += *workers {
		if err := ctx.Err(); err != nil {
			return hadFailure, err
		}
		end := min(first+*workers, len(urls))
		results := make([]cliResult, end-first)
		var done sync.WaitGroup
		for i, u := range urls[first:end] {
			done.Go(func() {
				v, err := one(u)
				results[i] = cliResult{URL: u, Data: v}
				if err != nil {
					results[i].Error = err.Error()
				}
			})
		}
		done.Wait()
		for _, r := range results {
			if r.Error != "" {
				hadFailure = true
			}
			if err := enc.Encode(r); err != nil {
				return hadFailure, err
			}
		}
	}
	return hadFailure, nil
}

func run() int {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	args := os.Args[1:]
	if len(args) == 0 || args[0] == "--help" || args[0] == "help" {
		fmt.Print("spindle ", version, "\n\nCommands: extract, html, snapshot, render, compare, smart, serve, version\nRun each command with --help for options.\n")
		return 0
	}
	var err error
	var failed bool
	switch args[0] {
	case "version", "--version":
		fmt.Println("spindle", version)
		return 0
	case "--native-worker":
		err = workerMode()
	case "serve":
		err = serve(ctx, args[1:])
	case "extract", "snapshot", "html":
		failed, err = cli(ctx, args[0], args[1:])
	case "render", "compare":
		err = renderCLI(ctx, args[0], args[1:])
	case "native":
		err = nativeCLI(ctx, args[1:])
	case "smart":
		failed, err = smartCLI(ctx, args[1:])
	default:
		err = fmt.Errorf("unknown command %q", args[0])
	}
	if errors.Is(err, flag.ErrHelp) {
		return 0
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "spindle:", err)
		return 1
	}
	if failed {
		return 1
	}
	return 0
}

func main() { os.Exit(run()) }
