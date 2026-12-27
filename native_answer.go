package main

import (
	"context"
	"time"

	"spindle.local/browser/native"
)

// nativeAnswer tries the fast lane on an already-fetched document. It reports
// false when the lane cannot answer, so the caller uses the browser instead.
func nativeAnswer(ctx context.Context, f *fetcher, initial *response, address string, fields map[string]string, timeout time.Duration) (string, bool, map[string]float64) {
	started := time.Now()
	worker, err := lane(timeout)
	if err != nil {
		return "", false, nil
	}
	resources := fetchResources(ctx, f, scriptURLs(string(initial.body), address))
	prefetched := time.Since(started)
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
	timings := map[string]float64{
		"lane_prefetch": elapsedMilliseconds(prefetched),
		"lane_run":      elapsedMilliseconds(time.Since(started) - prefetched),
	}
	if err != nil || !ok {
		return "", false, timings
	}
	return markup, true, timings
}
