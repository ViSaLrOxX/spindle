package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestEgressAddressPolicy(t *testing.T) {
	for _, tc := range []struct {
		address string
		allowed bool
	}{
		{"8.8.8.8", true}, {"2606:4700:4700::1111", true},
		{"127.0.0.1", false}, {"::1", false}, {"::ffff:127.0.0.1", false},
		{"10.0.0.4", false}, {"172.16.0.1", false}, {"192.168.0.10", false},
		{"169.254.1.2", false}, {"100.64.1.2", false}, {"198.18.0.1", false},
		{"192.0.2.12", false}, {"203.0.113.4", false}, {"240.0.0.99", false},
		{"::", false}, {"fc00::3", false}, {"fe80::1", false}, {"2001:db8::4", false},
	} {
		t.Run(tc.address, func(t *testing.T) {
			if got := publicIP(netip.MustParseAddr(tc.address)); got != tc.allowed {
				t.Fatalf("allow=%v want %v", got, tc.allowed)
			}
		})
	}
}

func TestURLPolicy(t *testing.T) {
	for _, tc := range []struct {
		input        string
		local, valid bool
	}{
		{"https://example.com:443/a", false, true}, {"http://example.com", false, true},
		{"http://127.0.0.1:3000/", false, false}, {"http://127.0.0.1:3000/", true, true},
		{"http://localhost:3000/", false, false}, {"http://localhost.:3000/", true, true},
		{"http://[::1]:8080/", true, true}, {"http://10.1.2.3/", true, false},
		{"file:///README.md", true, false}, {"https://user@example.com/", false, false},
		{"data:text/html,hello", true, false}, {"example.com", false, false}, {"http://print.local/", true, false},
		{"http://service.internal/", true, false}, {"http://intranet/", true, false},
	} {
		t.Run(tc.input, func(t *testing.T) {
			_, err := checkedURL(tc.input, tc.local)
			if (err == nil) != tc.valid {
				t.Fatalf("valid=%v want %v", err == nil, tc.valid)
			}
		})
	}
}

func TestAllowedResourceOrigins(t *testing.T) {
	origins, err := allowedOrigins([]string{"https://assets.example.com/", "https://fonts.example.com:443"}, false)
	if err != nil || len(origins) != 2 || origins[0].String() != "https://assets.example.com" {
		t.Fatalf("%v %v", origins, err)
	}
	for _, s := range []string{"file:///tmp", "https://example.com/image.png", "https://example.com/?q=a", "https://example.com/#a", "http://127.0.0.1:8080"} {
		if _, err := allowedOrigins([]string{s}, false); err == nil {
			t.Fatalf("expected invalid origin: %s", s)
		}
	}
}

func TestSnapshotExtractsFieldsAndDeterministicLinks(t *testing.T) {
	body := `<!doctype html><title>Depot &amp; Works</title><base href="/catalog/"><main><h1>Parts</h1><p class="price">15 <em>GBP</em></p><p hidden>draft</p><script>let v='source only'</script><a href="lamp#small"> Lamp </a><a href="lamp#small">Other label</a><a href="mailto:a@example.com">Mail</a><template><a href="other">Other</a></template></main>`
	u, _ := url.Parse("https://example.com/field/overview")
	data := &response{url: u, status: 200, body: []byte(body), header: http.Header{"Content-Type": []string{"text/html; charset=utf-8"}}}
	rules, err := compileSpec(map[string]string{"price": "main .price", "heading": "h1", "missing": ".no-match", "hidden": "[hidden]", "inline": "em, strong"})
	if err != nil {
		t.Fatal(err)
	}
	s, err := collect(data, "static", rules)
	if err != nil {
		t.Fatal(err)
	}
	if s.Title != "Depot & Works" || s.Fields["price"] != "15 GBP" || s.Fields["heading"] != "Parts" || s.Fields["missing"] != nil || s.Fields["hidden"] != nil || s.Fields["inline"] != "GBP" || len(s.SHA256) != 64 || s.Bytes != len(body) {
		t.Fatalf("bad data: %+v", s)
	}
	if len(s.Links) != 1 || s.Links[0] != (link{URL: "https://example.com/catalog/lamp#small", Text: "Lamp"}) {
		t.Fatalf("bad links: %+v", s.Links)
	}
	if strings.Contains(s.Text, "draft") || strings.Contains(s.Text, "source only") {
		t.Fatalf("unexpected hidden content: %s", s.Text)
	}
}

func TestDocumentCharsetAndMalformedHTML(t *testing.T) {
	b := []byte("<!doctype html><title>Caf\xe9</title><strong>Cr\xe8me<p>Brul\xe9e")
	u, _ := url.Parse("https://example.com")
	for _, ct := range []string{"text/html; charset=windows-1252", "text/html"} {
		r := &response{url: u, status: 200, body: b, header: http.Header{"Content-Type": []string{ct}}}
		s, err := collect(r, "static", nil)
		if err != nil || s.Title != "Café" || !strings.Contains(s.Text, "Crème") {
			t.Fatalf("%+v %v", s, err)
		}
	}
}

func TestElementAndLinkLimits(t *testing.T) {
	long := strings.Repeat("é", 40000)
	var b strings.Builder
	b.WriteString("<p>" + long + "</p>")
	for i := range maxLinks + 5 {
		fmt.Fprintf(&b, "<a href=\"/%d\">item</a>", i)
	}
	u, _ := url.Parse("https://example.com")
	d := &response{url: u, status: 200, body: []byte(b.String()), header: http.Header{"Content-Type": []string{"text/html; charset=utf-8"}}}
	s, err := collect(d, "static", nil)
	if err != nil || !s.LinksTruncated || len(s.Links) != maxLinks || !s.TextTruncated || len(s.Text) > 64*1024 {
		t.Fatalf("limits failed: %v, links=%d, chars=%d", err, len(s.Links), len(s.Text))
	}
}

func TestSelectorsValidate(t *testing.T) {
	for _, m := range []map[string]string{{"": "h1"}, {"k": ""}, {"k": "div["}, {"k": strings.Repeat("a", 257)}} {
		if _, err := compileSpec(m); err == nil {
			t.Fatalf("accepted invalid spec %v", m)
		}
	}
	many := map[string]string{}
	for i := range maxFields + 1 {
		many[fmt.Sprint(i)] = "h1"
	}
	if _, err := compileSpec(many); err == nil {
		t.Fatal("accepted too many fields")
	}
}

func originFixture(t *testing.T) *httptest.Server {
	t.Helper()
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/redirect":
			http.Redirect(w, r, "/ok", 302)
		case "/blocked":
			http.Redirect(w, r, "http://192.168.1.1/", 302)
		case "/bad":
			w.Header().Set("Content-Type", "text/plain")
			fmt.Fprint(w, "not HTML")
		case "/large":
			w.Header().Set("Content-Type", "text/html")
			fmt.Fprint(w, strings.Repeat("x", 2048))
		case "/delay":
			<-r.Context().Done()
		case "/gone":
			http.Error(w, "gone", 410)
		default:
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			fmt.Fprint(w, "<!doctype html><h1>Origin</h1>")
		}
	}))
	t.Cleanup(s.Close)
	return s
}

func TestFetchFollowsCheckedRedirects(t *testing.T) {
	s := originFixture(t)
	f := newFetcher(true, 1024)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	r, err := f.get(ctx, s.URL+"/redirect", nil, true)
	if err != nil || r.url.Path != "/ok" || r.status != 200 {
		t.Fatalf("%+v %v", r, err)
	}
	r, err = f.get(ctx, s.URL+"/redirect", nil, false)
	if err != nil || r.url.Path != "/redirect" || r.status != 302 {
		t.Fatalf("%+v %v", r, err)
	}
	if _, err := f.get(ctx, s.URL+"/blocked", nil, true); err == nil {
		t.Fatal("private destination should be disallowed")
	}
	if _, err := f.get(ctx, s.URL+"/large", nil, true); err == nil {
		t.Fatal("large body should be rejected")
	}
}

func TestProcessProtocolErrors(t *testing.T) {
	s := originFixture(t)
	f := newFetcher(true, 1024)
	for _, path := range []string{"/bad", "/large", "/gone"} {
		if _, err := process(context.Background(), f, "extract", s.URL+path, nil); err == nil {
			t.Fatalf("expected rejection for %s", path)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if _, err := process(ctx, f, "extract", s.URL+"/delay", nil); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("deadline failure %v", err)
	}
}

func TestServiceRoutes(t *testing.T) {
	s := originFixture(t)
	h := handler(newFetcher(true, 1024), 2, time.Second, nil)
	for _, tc := range []struct {
		name, method, path, contentType, host, origin, payload string
		status                                                 int
	}{
		{"health", "GET", "/health", "", "127.0.0.1", "", "", 200},
		{"extract", "POST", "/v1/extract", "application/json", "127.0.0.1", "", `{"url":"` + s.URL + `","spec":{"heading":"h1"}}`, 200},
		{"html", "POST", "/v1/html", "application/json", "127.0.0.1", "", `{"url":"` + s.URL + `"}`, 200},
		{"origin", "POST", "/v1/extract", "application/json", "127.0.0.1", "https://example.com", "{}", 403},
		{"host", "GET", "/health", "", "example.com", "", "", 403},
		{"unknown", "GET", "/unknown", "", "127.0.0.1", "", "", 404},
		{"verb", "GET", "/v1/extract", "", "127.0.0.1", "", "", 405},
		{"media type", "POST", "/v1/extract", "text/plain", "127.0.0.1", "", "{}", 415},
		{"unknown field", "POST", "/v1/extract", "application/json", "127.0.0.1", "", `{"unknown":true}`, 400},
		{"body type", "POST", "/v1/extract", "application/json", "127.0.0.1", "", `{"spec":{"x":{}}}`, 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			q := httptest.NewRequest(tc.method, "http://"+tc.host+tc.path, strings.NewReader(tc.payload))
			q.Header.Set("Content-Type", tc.contentType)
			q.Header.Set("Origin", tc.origin)
			w := httptest.NewRecorder()
			h.ServeHTTP(w, q)
			if w.Code != tc.status {
				t.Fatalf("status=%d want=%d %s", w.Code, tc.status, w.Body)
			}
			if tc.name == "extract" {
				var d map[string]any
				if err := json.Unmarshal(w.Body.Bytes(), &d); err != nil || d["heading"] != "Origin" {
					t.Fatalf("bad body %v %v", d, err)
				}
			}
			if tc.name == "html" && !strings.HasPrefix(w.Header().Get("Content-Type"), "text/plain") {
				t.Fatal("untrusted markup must be served as plain text")
			}
		})
	}
}

func TestBridgeAuthorizesOnlyScopedRequests(t *testing.T) {
	a, b := originFixture(t), originFixture(t)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	f := newFetcher(true, 1024)
	initial, err := f.get(ctx, a.URL, nil, true)
	if err != nil {
		t.Fatal(err)
	}
	bURL, _ := url.Parse(b.URL)
	bridgeURL, stop, err := bridge(ctx, f, initial, "synthetic-test-token", []*url.URL{bURL})
	if err != nil {
		t.Fatal(err)
	}
	defer stop()
	for _, tc := range []struct {
		name, target, token string
		navigate            bool
		status              int
	}{
		{"no token", a.URL, "", true, 403},
		{"document", a.URL, "synthetic-test-token", true, 200},
		{"allowed subresource", b.URL, "synthetic-test-token", false, 200},
		{"different document origin", b.URL, "synthetic-test-token", true, 403},
		{"resource redirect", a.URL + "/redirect", "synthetic-test-token", false, 502},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body, _ := json.Marshal(map[string]any{"url": tc.target, "navigation": tc.navigate})
			req, err := http.NewRequestWithContext(ctx, "POST", bridgeURL, bytes.NewReader(body))
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+tc.token)
			r, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer r.Body.Close()
			if r.StatusCode != tc.status {
				body, _ := io.ReadAll(r.Body)
				t.Fatalf("status=%d want=%d; %s", r.StatusCode, tc.status, body)
			}
		})
	}
}

func TestFirstEligibleSelectorAndExplicitTruncation(t *testing.T) {
	u, _ := url.Parse("https://example.com/")
	r := &response{url: u, status: 200, body: []byte("<title>" + strings.Repeat("A", 600) + "</title><p class=price hidden>draft</p><p class=price>25 GBP</p><p id=big>" + strings.Repeat("é", 20000) + "</p><a href=\"\">Same document</a>"), header: http.Header{"Content-Type": []string{"text/html; charset=utf-8"}}}
	rules, err := compileSpec(map[string]string{"price": ".price", "big": "#big"})
	if err != nil {
		t.Fatal(err)
	}
	v, err := collect(r, "static", rules)
	if err != nil {
		t.Fatal(err)
	}
	if v.Fields["price"] != "25 GBP" || !v.TitleTruncated || len(v.Title) != 512 || len(v.FieldsTruncated) != 1 || v.FieldsTruncated[0] != "big" || len(v.Fields["big"].(string)) != maxValue || len(v.Links) != 1 || v.Links[0].URL != u.String() {
		t.Fatalf("unexpected evidence: %+v", v)
	}
}

func TestDocumentOriginNormalization(t *testing.T) {
	for _, tc := range []struct{ input, want string }{{"https://Example.com:443", "https://example.com/"}, {"https://café.example/", "https://xn--caf-dma.example/"}, {"http://example.com:00081", "http://example.com:81/"}} {
		u, err := checkedURL(tc.input, false)
		if err != nil || u.String() != tc.want {
			t.Fatalf("%v %v", u, err)
		}
	}
}

func TestDownloadBudgetWaitsForInFlightRoom(t *testing.T) {
	const size = 2 << 20
	budget := downloadBudget{left: 16 << 20, changed: make(chan struct{})}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	initial, err := budget.reserve(ctx, size)
	if err != nil || initial != size {
		t.Fatal(initial, err)
	}
	budget.settle(initial, initial)
	for range 7 {
		held, err := budget.reserve(ctx, size)
		if held != size || err != nil {
			t.Fatal(held, err)
		}
	}
	waiting := make(chan int64, 1)
	go func() { n, _ := budget.reserve(ctx, size); waiting <- n }()
	select {
	case n := <-waiting:
		t.Fatalf("reservation should wait, got %d", n)
	case <-time.After(20 * time.Millisecond):
	}
	budget.settle(size, 0)
	select {
	case n := <-waiting:
		if n != size {
			t.Fatal(n)
		}
		budget.settle(n, 25)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	for range 6 {
		budget.settle(size, 10)
	}
	n, err := budget.reserve(ctx, 16<<20)
	if want := int64(14<<20) - 25 - 60; err != nil || n != want {
		t.Fatalf("reservation %d, want %d: %v", n, want, err)
	}
	budget.settle(n, n)
}

func TestRendererCloseCancelsHeldFetch(t *testing.T) {
	entered := make(chan struct{})
	left := make(chan struct{})
	site := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(entered)
		<-r.Context().Done()
		close(left)
	}))
	defer site.Close()
	ctx, cancel := context.WithCancel(context.Background())
	r := &residentRenderer{lifetime: ctx, cancel: cancel, lane: make(chan struct{}, 1), worker: &warmWorker{stopped: true}}
	finished := make(chan error, 1)
	request, end := context.WithTimeout(context.Background(), 3*time.Second)
	defer end()
	go func() {
		_, err := r.extract(request, newFetcher(true, 1024), site.URL, nil, "", "visible")
		finished <- err
	}()
	select {
	case <-entered:
	case <-request.Done():
		t.Fatal("fixture was never contacted")
	}
	closed := make(chan struct{})
	go func() { r.close(); close(closed) }()
	select {
	case <-closed:
	case <-time.After(time.Second):
		t.Fatal("shutdown did not cancel the in-flight fetch")
	}
	if err := <-finished; !errors.Is(err, context.Canceled) {
		t.Fatalf("expected cancellation, got %v", err)
	}
	select {
	case <-left:
	case <-request.Done():
		t.Fatal("origin did not observe cancellation")
	}
}

func TestCompileCacheDirectory(t *testing.T) {
	if got, err := compileCacheDirectory(""); got != "" || err != nil {
		t.Fatalf("disabled cache: %q, %v", got, err)
	}
	base := t.TempDir()
	private := filepath.Join(base, "private")
	if err := os.Mkdir(private, 0700); err != nil {
		t.Fatal(err)
	}
	if got, err := compileCacheDirectory(private); got != private || err != nil {
		t.Fatalf("private cache directory rejected: %q, %v", got, err)
	}
	shared := filepath.Join(base, "shared")
	if err := os.Mkdir(shared, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(shared, 0755); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(base, "ordinary-file")
	if err := os.WriteFile(file, nil, 0700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(base, "redirect")
	if err := os.Symlink(private, link); err != nil {
		t.Fatal(err)
	}
	missing := filepath.Join(base, "new")
	for _, path := range []string{shared, file, link, missing} {
		if _, err := compileCacheDirectory(path); err == nil {
			t.Fatalf("invalid cache directory accepted: %q", path)
		}
	}
	if _, err := os.Stat(missing); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("checking a missing directory created it: %v", err)
	}
}

func TestRenderedFieldsMatchSnapshot(t *testing.T) {
	origin := &url.URL{Scheme: "http", Host: "127.0.0.1:8080", Path: "/demo"}
	initial := &response{url: origin}
	rules, err := compileSpec(map[string]string{"stock": "#status", "value": "article", "long": "#long", "missing": "#absent"})
	if err != nil {
		t.Fatal(err)
	}
	markup := `<!doctype html><noscript><p id="status">Alternative</p></noscript><section hidden><p id="status">Hidden</p></section><h1 id="status"> In stock </h1><article>Hello<br>world</article><p id="long">` + strings.Repeat("α", maxValue) + `</p>`
	runner := func(context.Context, renderOptions) (browserEnvelope, error) {
		return browserEnvelope{URL: origin.String(), HTML: markup, Engine: "Fixture runtime", Status: 200}, nil
	}
	fetcher := newFetcher(true, staticLimit)
	ctx := context.Background()
	full, _, err := renderedPage(ctx, initial, fetcher, rules, renderOptions{}, nil, runner)
	if err != nil {
		t.Fatal(err)
	}
	got, err := captureFields(ctx, initial, fetcher, rules, renderOptions{}, nil, runner)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got.fields, full.Snapshot.Fields) || !reflect.DeepEqual(got.limits, full.Snapshot.FieldsTruncated) || got.url != full.Snapshot.URL || got.browser != full.Browser {
		t.Fatal("field-only output differs from the full capture")
	}
	if got.fields["stock"] != "In stock" || got.fields["value"] != "Hello world" || got.fields["missing"] != nil || !reflect.DeepEqual(got.limits, []string{"long"}) {
		t.Fatal("field-only extraction changed text, hidden content, missing fields or limits")
	}
	invalid := func(context.Context, renderOptions) (browserEnvelope, error) {
		return browserEnvelope{URL: "http://localhost:8080/demo", HTML: markup, Status: 200}, nil
	}
	if _, err := captureFields(ctx, initial, fetcher, rules, renderOptions{}, nil, invalid); err == nil {
		t.Fatal("field-only extraction accepted an unrelated capture origin")
	}
}

func BenchmarkRenderedOutput(b *testing.B) {
	origin := &url.URL{Scheme: "https", Host: "example.org"}
	page := &response{url: origin, status: 200, header: http.Header{"Content-Type": []string{"text/html; charset=utf-8"}}}
	rules, err := compileSpec(map[string]string{"stock": "#status", "price": "#price"})
	if err != nil {
		b.Fatal(err)
	}
	for _, links := range []int{16, 20000} {
		var doc strings.Builder
		doc.WriteString(`<!doctype html><h1 id="status">In stock</h1><span id="price">24.00</span>`)
		for i := range links {
			fmt.Fprintf(&doc, "<p><a href='/item/%d'>Item %d availability and delivery information</a></p>", i, i)
		}
		page.body = []byte(doc.String())
		for _, fieldsOnly := range []bool{false, true} {
			b.Run(fmt.Sprintf("links_%d/fields_only_%t", links, fieldsOnly), func(b *testing.B) {
				ctx := context.Background()
				b.ReportAllocs()
				b.SetBytes(int64(len(page.body)))
				for b.Loop() {
					if !fieldsOnly {
						if _, err := collectWithContext(ctx, page, "rendered", rules); err != nil {
							b.Fatal(err)
						}
						continue
					}
					parsed, err := parseRenderedPage(ctx, page)
					if err != nil {
						b.Fatal(err)
					}
					if _, _, err := extractWithLimits(ctx, parsed, rules); err != nil {
						b.Fatal(err)
					}
				}
			})
		}
	}
}
