package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"slices"
	"strings"
	"time"
)

type staticAttempt struct {
	url      string
	response *response
	fields   map[string]any
	limits   []string
	err      error
}

type smartOutcome struct {
	URL               string         `json:"url"`
	FinalURL          string         `json:"final_url,omitempty"`
	Mode              string         `json:"mode"`
	Fields            map[string]any `json:"fields,omitempty"`
	FieldsTruncated   []string       `json:"fields_truncated,omitempty"`
	RequiredTruncated []string       `json:"required_truncated,omitempty"`
	FallbackFor       []string       `json:"fallback_for,omitempty"`
	Missing           []string       `json:"missing,omitempty"`
	Browser           string         `json:"browser,omitempty"`
	Error             string         `json:"error,omitempty"`
}

func absentFields(fields map[string]any, required []string) []string {
	result := make([]string, 0)
	for _, key := range required {
		s, ok := fields[key].(string)
		if !ok || s == "" {
			result = append(result, key)
		}
	}
	return result
}

func tryStatic(ctx context.Context, f *fetcher, raw string, rules []rule, timeout time.Duration) staticAttempt {
	a := staticAttempt{url: raw}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	a.response, a.err = f.get(ctx, raw, nil, true)
	if a.err != nil {
		return a
	}
	a.err = a.response.isHTML()
	if a.err != nil {
		return a
	}
	doc, err := parsePageWithMode(ctx, a.response.body, a.response.header.Get("Content-Type"), false)
	if err != nil {
		a.err = err
		return a
	}
	a.fields, a.limits, a.err = extractWithLimits(ctx, doc, rules)
	if a.err == nil {
		a.err = ctx.Err()
	}
	return a
}

func smartCLI(ctx context.Context, args []string) (bool, error) {
	flags := flag.NewFlagSet("smart", flag.ContinueOnError)
	spec := flags.String("spec", "{}", "JSON object mapping field names to CSS selectors")
	input := flags.String("input", "", "one URL per line, or - for stdin")
	workers := flags.Int("workers", 4, "maximum concurrent static fetches")
	wait := flags.String("wait", "load", "render at load or domcontentloaded")
	ready := flags.String("ready", "", "wait for a CSS selector if rendering")
	readyState := flags.String("ready-state", "visible", "selector readiness: visible or attached")
	staticTimeout := flags.Duration("timeout", 15*time.Second, "per-URL static deadline")
	renderTimeout := flags.Duration("render-timeout", 20*time.Second, "per-URL Chromium deadline")
	loopback := flags.Bool("allow-loopback", false, "also permit local fixture destinations")
	var required, resourceFlags multiFlag
	flags.Var(&required, "require", "a field that must have non-empty text; missing fields trigger Chromium (repeatable)")
	flags.Var(&resourceFlags, "resource-origin", "permit GET subresources from this exact additional origin (repeatable)")
	if err := flags.Parse(args); err != nil {
		return false, err
	}
	if len(*spec) > 32768 || !validReady(*ready, *readyState) || len(required) == 0 || *workers < 1 || *workers > 16 || !slices.Contains([]string{"load", "domcontentloaded"}, *wait) || *staticTimeout < time.Millisecond || *staticTimeout > time.Minute || *renderTimeout < time.Second || *renderTimeout > time.Minute {
		return false, errors.New("invalid smart settings; declare at least one --require field")
	}
	var fields map[string]string
	if err := readJSON(strings.NewReader(*spec), &fields); err != nil {
		return false, err
	}
	rules, err := compileSpec(fields)
	if err != nil {
		return false, err
	}
	resources, err := allowedOrigins(resourceFlags, *loopback)
	if err != nil {
		return false, err
	}
	slices.Sort(required)
	required = slices.Compact(required)
	for _, key := range required {
		if _, ok := fields[key]; !ok {
			return false, fmt.Errorf("required field %q is absent from --spec", key)
		}
	}
	urls, err := inputURLs(*input, flags.Args())
	if err != nil {
		return false, err
	}
	if len(urls) == 0 || len(urls) > 100000 {
		return false, errors.New("supply 1 to 100,000 URLs")
	}
	f := newFetcher(*loopback, staticLimit)
	writer := json.NewEncoder(os.Stdout)
	var worker *warmWorker
	defer func() {
		if worker != nil {
			worker.close()
		}
	}()
	options := renderOptions{Wait: *wait, ReadyAt: *ready, ReadyState: *readyState, ViewportWidth: 1280, ViewportHeight: 800}
	failed := false
	for first := 0; first < len(urls); first += *workers {
		if err := ctx.Err(); err != nil {
			return failed, err
		}
		last := min(first+*workers, len(urls))
		groupCtx, cancelGroup := context.WithCancel(ctx)
		group := make([]chan staticAttempt, last-first)
		for index, u := range urls[first:last] {
			result := make(chan staticAttempt, 1)
			group[index] = result
			go func() { result <- tryStatic(groupCtx, f, u, rules, *staticTimeout) }()
		}
		for _, result := range group {
			var a staticAttempt
			select {
			case <-ctx.Done():
			case a = <-result:
			}
			if err := ctx.Err(); err != nil {
				cancelGroup()
				return failed, err
			}
			item := smartOutcome{URL: a.url, Mode: "static", Fields: a.fields, FieldsTruncated: a.limits}
			if a.response != nil {
				item.FinalURL = a.response.url.String()
			}
			if a.err != nil {
				item.Error = a.err.Error()
				failed = true
			} else if missing := absentFields(a.fields, required); len(missing) > 0 {
				item.Mode = "rendered"
				item.FallbackFor = missing
				var err error
				if worker == nil || worker.stopped {
					worker, err = startWorker(ctx, 0, false)
				}
				if err == nil {
					step, cancel := context.WithTimeout(ctx, *renderTimeout)
					var result renderedFields
					result, err = captureFields(step, a.response, f, rules, options, resources, worker.capture)
					cancel()
					if err == nil {
						item.Fields = result.fields
						item.FieldsTruncated = result.limits
						item.FinalURL = result.url
						item.Browser = result.browser
						item.Missing = absentFields(item.Fields, required)
						if len(item.Missing) > 0 {
							item.Error = "required fields are still missing after rendering"
							failed = true
						}
					}
				}
				if err != nil {
					item.Mode = "render-failed"
					item.Missing = missing
					item.Error = err.Error()
					failed = true
				}
			}
			for _, key := range item.FieldsTruncated {
				if slices.Contains(required, key) {
					item.RequiredTruncated = append(item.RequiredTruncated, key)
				}
			}
			if len(item.RequiredTruncated) > 0 && item.Error == "" {
				item.Error = "required fields exceed the field text limit"
				failed = true
			}
			if err := writer.Encode(item); err != nil {
				cancelGroup()
				return failed, err
			}
		}
		cancelGroup()
	}
	return failed, ctx.Err()
}
