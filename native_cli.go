package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"

	"spindle.local/browser/native"
)

// nativeCLI answers a page with the embedded engine, or reports that it cannot.
// It exists so the fast lane can be exercised on its own before the browser
// path consults it.
func nativeCLI(ctx context.Context, args []string) error {
	flags := flag.NewFlagSet("native", flag.ContinueOnError)
	spec := flags.String("spec", "{}", "JSON object mapping field names to CSS selectors")
	timeout := flags.Duration("timeout", 5*time.Second, "total deadline")
	loopback := flags.Bool("allow-loopback", false, "also permit local fixture destinations")
	batch := flags.Bool("batch", false, "read {url, spec} lines from stdin and answer them with one worker")
	fallback := flags.Bool("fallback", false, "answer a declined page with the browser instead of reporting it")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if *batch {
		return nativeBatch(ctx, *timeout, *loopback, *fallback)
	}
	if flags.NArg() != 1 || len(*spec) > 32768 || *timeout < 100*time.Millisecond || *timeout > time.Minute {
		return errors.New("supply one URL after the options")
	}
	var fields map[string]string
	if err := readJSON(strings.NewReader(*spec), &fields); err != nil {
		return err
	}
	rules, err := compileSpec(fields)
	if err != nil {
		return err
	}
	if _, err := checkedURL(flags.Arg(0), *loopback); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, *timeout)
	defer cancel()
	if early, err := lane(*timeout); err == nil {
		early.warm()
	}
	f := newFetcher(*loopback, staticLimit)
	initial, err := f.get(ctx, flags.Arg(0), nil, true)
	if err != nil {
		return err
	}
	if err := initial.isHTML(); err != nil {
		return err
	}
	worker, err := lane(*timeout)
	if err != nil {
		return err
	}
	started := time.Now()
	resources := fetchResources(ctx, f, scriptURLs(string(initial.body), flags.Arg(0)))
	page := native.Page{HTML: string(initial.body), URL: flags.Arg(0), Fields: fields, Resources: resources}
	page.Fetch = func(target string) (native.Resource, bool) {
		if ctx.Err() != nil {
			return native.Resource{}, false
		}
		res, err := f.get(ctx, target, nil, true)
		if err != nil || res.status != 200 || len(res.body) > 2<<20 {
			return native.Resource{}, false
		}
		return native.Resource{Body: string(res.body), Type: res.header.Get("Content-Type")}, true
	}
	markup, ok, err := worker.extract(ctx, page)
	if err != nil {
		return err
	}
	if !ok {
		if worker.reason != "" {
			fmt.Fprintln(os.Stderr, "native lane declined:", worker.reason)
		} else {
			fmt.Fprintln(os.Stderr, "native lane declined")
		}
		os.Exit(2)
	}
	rendered := &response{url: initial.url, status: initial.status, header: initial.header, body: []byte(markup)}
	view, err := collectWithContext(ctx, rendered, "native", rules)
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(map[string]any{"url": flags.Arg(0), "browser": "native", "snapshot": view, "elapsed_ms": elapsedMilliseconds(time.Since(started))})
}

// nativeBatch answers a stream of pages with one worker, so a run of pages pays
// process and engine setup once instead of once per page.
func nativeBatch(ctx context.Context, timeout time.Duration, loopback bool, fallback bool) error {
	worker, err := lane(timeout)
	if err != nil {
		return err
	}
	defer worker.close()
	reader := bufio.NewReader(os.Stdin)
	writer := bufio.NewWriter(os.Stdout)
	defer writer.Flush()
	encoder := json.NewEncoder(writer)
	for {
		line, err := reader.ReadBytes('\n')
		if len(line) == 0 && err != nil {
			return nil
		}
		var ask struct {
			URL  string            `json:"url"`
			Spec map[string]string `json:"spec"`
		}
		if json.Unmarshal(line, &ask) != nil || ask.URL == "" {
			_ = encoder.Encode(map[string]any{"error": "each line needs a url and a spec"})
			_ = writer.Flush()
			continue
		}
		answer := nativeOne(ctx, worker, ask.URL, ask.Spec, timeout, loopback, fallback)
		if err := encoder.Encode(answer); err != nil {
			return err
		}
		if err := writer.Flush(); err != nil {
			return err
		}
	}
}

// nativeOne answers a single page with an existing worker.
func nativeOne(ctx context.Context, worker *nativeLane, address string, fields map[string]string, timeout time.Duration, loopback bool, fallback bool) map[string]any {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	started := time.Now()
	if _, err := checkedURL(address, loopback); err != nil {
		return map[string]any{"url": address, "error": err.Error()}
	}
	f := newFetcher(loopback, staticLimit)
	initial, err := f.get(ctx, address, nil, true)
	if err != nil {
		return map[string]any{"url": address, "error": err.Error()}
	}
	if err := initial.isHTML(); err != nil {
		return map[string]any{"url": address, "error": err.Error()}
	}
	resources := fetchResources(ctx, f, scriptURLs(string(initial.body), address))
	page := native.Page{HTML: string(initial.body), URL: address, Fields: fields, Resources: resources}
	page.Fetch = func(target string) (native.Resource, bool) {
		if ctx.Err() != nil {
			return native.Resource{}, false
		}
		res, err := f.get(ctx, target, nil, true)
		if err != nil || res.status != 200 || len(res.body) > 2<<20 {
			return native.Resource{}, false
		}
		return native.Resource{Body: string(res.body), Type: res.header.Get("Content-Type")}, true
	}
	markup, ok, err := worker.extract(ctx, page)
	if err != nil {
		return map[string]any{"url": address, "error": err.Error()}
	}
	if !ok {
		if fallback {
			if view, err := browserAnswer(ctx, address, fields, timeout, loopback); err == nil {
				return map[string]any{"url": address, "browser": "Chromium", "snapshot": view, "elapsed_ms": elapsedMilliseconds(time.Since(started))}
			}
		}
		return map[string]any{"url": address, "declined": true, "elapsed_ms": elapsedMilliseconds(time.Since(started))}
	}
	rendered := &response{url: initial.url, status: initial.status, header: initial.header, body: []byte(markup)}
	rules, err := compileSpec(fields)
	if err != nil {
		return map[string]any{"url": address, "error": err.Error()}
	}
	view, err := collectWithContext(ctx, rendered, "native", rules)
	if err != nil {
		return map[string]any{"url": address, "error": err.Error()}
	}
	return map[string]any{"url": address, "browser": "native", "snapshot": view, "elapsed_ms": elapsedMilliseconds(time.Since(started))}
}

// browserAnswer renders a declined page the same way the single-page command
// does, by running that command in a child process, so the batch fallback and
// the one-page path cannot drift apart.
func browserAnswer(ctx context.Context, address string, fields map[string]string, timeout time.Duration, loopback bool) (map[string]any, error) {
	self, err := os.Executable()
	if err != nil {
		return nil, err
	}
	spec, err := json.Marshal(fields)
	if err != nil {
		return nil, err
	}
	args := []string{"render", "--spec", string(spec), "--timeout", timeout.String()}
	if loopback {
		args = append(args, "--allow-loopback")
	}
	args = append(args, address)
	command := exec.CommandContext(ctx, self, args...)
	command.Env = os.Environ()
	output, err := command.Output()
	if err != nil {
		return nil, err
	}
	var report struct {
		Snapshot map[string]any `json:"snapshot"`
	}
	if err := json.Unmarshal(output, &report); err != nil {
		return nil, err
	}
	if report.Snapshot == nil {
		return nil, errors.New("browser answered without a snapshot")
	}
	return report.Snapshot, nil
}
