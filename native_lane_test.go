package main

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"

	"spindle.local/browser/native"
)

func TestLaneAnswersAndReusesWorker(t *testing.T) {
	if os.Getenv("SPINDLE_NATIVE_LANE_TEST") == "" {
		t.Skip("set SPINDLE_NATIVE_LANE_TEST=1 to exercise the sandboxed worker")
	}
	page := `<!doctype html><html lang="en"><head><title>Lane</title></head><body><h1 id="t">Loading</h1><script>document.querySelector('#t').textContent='Ready';</script></body></html>`
	worker, err := newNativeLane(5 * time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer worker.close()
	first := time.Now()
	markup, ok, err := worker.extract(context.Background(), native.Page{HTML: page, URL: "http://example.test/", Fields: map[string]string{"t": "#t"}})
	if err != nil || !ok {
		t.Fatalf("first answer: ok=%v err=%v", ok, err)
	}
	if !strings.Contains(markup, "Ready") {
		t.Fatalf("unexpected markup: %s", markup)
	}
	firstTook := time.Since(first)
	second := time.Now()
	if _, ok, err := worker.extract(context.Background(), native.Page{HTML: page, URL: "http://example.test/", Fields: map[string]string{"t": "#t"}}); err != nil || !ok {
		t.Fatalf("second answer: ok=%v err=%v", ok, err)
	}
	secondTook := time.Since(second)
	t.Logf("first page %v, second page %v", firstTook, secondTook)
	if secondTook >= firstTook {
		t.Fatalf("reuse did not help: first %v, second %v", firstTook, secondTook)
	}
}
