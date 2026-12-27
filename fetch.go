package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"

	"golang.org/x/net/idna"
	"strings"
	"time"
)

var globalV6 = netip.MustParsePrefix("2000::/3")

var egressExcluded = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"), netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.88.99.0/24"), netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"), netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("240.0.0.0/4"), netip.MustParsePrefix("64:ff9b::/96"),
	netip.MustParsePrefix("64:ff9b:1::/48"), netip.MustParsePrefix("100::/64"),
	netip.MustParsePrefix("2001::/23"), netip.MustParsePrefix("2001:db8::/32"),
	netip.MustParsePrefix("2002::/16"), netip.MustParsePrefix("3fff::/20"),
}

type fetcher struct {
	client        *http.Client
	allowLoopback bool
	maxBody       int64
}

type response struct {
	url    *url.URL
	status int
	header http.Header
	body   []byte
}

func publicIP(address netip.Addr) bool {
	address = address.Unmap()
	if !address.IsGlobalUnicast() || address.IsPrivate() || address.Zone() != "" || (address.Is6() && !globalV6.Contains(address)) {
		return false
	}
	for _, block := range egressExcluded {
		if block.Contains(address) {
			return false
		}
	}
	return true
}

func checkedURL(raw string, allowLoopback bool) (*url.URL, error) {
	if len(raw) == 0 || len(raw) > 8192 {
		return nil, errors.New("URL length is outside limits")
	}
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil {
		return nil, errors.New("use an absolute http or https URL without credentials")
	}
	if strings.ContainsAny(u.Host, "%\\") {
		return nil, errors.New("invalid destination")
	}
	host := strings.ToLower(u.Hostname())
	var port = u.Port()
	if strings.HasSuffix(u.Host, ":") {
		return nil, errors.New("invalid port")
	}
	if port != "" {
		n, e := strconv.Atoi(port)
		if e != nil || n <= 0 || n > 65535 {
			return nil, errors.New("invalid port")
		}
		port = strconv.Itoa(n)
		if (u.Scheme == "http" && port == "80") || (u.Scheme == "https" && port == "443") {
			port = ""
		}
	}
	if ip, e := netip.ParseAddr(host); e == nil {
		host = ip.String()
	} else {
		ascii, e := idna.Lookup.ToASCII(host)
		if e != nil || len(ascii) > 254 {
			return nil, errors.New("invalid hostname")
		}
		host = strings.ToLower(ascii)
	}
	policyHost := strings.TrimRight(host, ".")
	if port != "" {
		u.Host = net.JoinHostPort(host, port)
	} else if strings.Contains(host, ":") {
		u.Host = "[" + host + "]"
	} else {
		u.Host = host
	}
	host = policyHost
	if addr, err := netip.ParseAddr(host); err == nil {
		if !publicIP(addr) && !(allowLoopback && addr.Unmap().IsLoopback()) {
			return nil, errors.New("non-public destination blocked")
		}
	} else if host == "localhost" {
		if !allowLoopback {
			return nil, errors.New("localhost blocked")
		}
	} else if !strings.Contains(host, ".") || strings.HasSuffix(host, ".localhost") || strings.HasSuffix(host, ".local") || strings.HasSuffix(host, ".internal") {
		return nil, errors.New("non-public destination blocked")
	}
	u.Fragment = ""
	if err := canonicalURLPath(u); err != nil {
		return nil, err
	}
	u.RawQuery = canonicalQuery(u.RawQuery)
	return u, nil
}

func canonicalURLPath(u *url.URL) error {
	if u.Path == "" {
		u.Path = "/"
		return nil
	}
	escaped := u.EscapedPath()
	segments := strings.Split(escaped, "/")
	grid := make([]string, 0, len(segments))
	for i, s := range segments {
		dots := strings.ReplaceAll(strings.ReplaceAll(s, "%2e", "."), "%2E", ".")
		if dots != "." && dots != ".." {
			grid = append(grid, s)
			continue
		}
		if dots == ".." && len(grid) > 1 {
			grid = grid[:len(grid)-1]
		}
		if i == len(segments)-1 {
			grid = append(grid, "")
		}
	}
	canonical := strings.Join(grid, "/")
	if canonical == "" {
		canonical = "/"
	}
	path, err := url.PathUnescape(canonical)
	if err != nil {
		return err
	}
	u.Path = path
	u.RawPath = canonical
	return nil
}

func canonicalQuery(raw string) string {
	const hex = "0123456789ABCDEF"
	var out strings.Builder
	for i := 0; i < len(raw); i++ {
		b := raw[i]
		if b <= 32 || b >= 127 || strings.IndexByte("\"' <>", b) >= 0 {
			out.WriteByte('%')
			out.WriteByte(hex[b>>4])
			out.WriteByte(hex[b&15])
		} else {
			out.WriteByte(b)
		}
	}
	return out.String()
}

func newFetcher(allowLoopback bool, maxBody int64) *fetcher {
	connect := &net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}
	tr := &http.Transport{
		MaxIdleConns: 128, MaxIdleConnsPerHost: 32, MaxConnsPerHost: 64,
		IdleConnTimeout: 45 * time.Second, TLSHandshakeTimeout: 5 * time.Second,
		ResponseHeaderTimeout: 12 * time.Second, ForceAttemptHTTP2: true,
		MaxResponseHeaderBytes: 128 * 1024,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			var ips []netip.Addr
			ip, parseErr := netip.ParseAddr(host)
			if parseErr == nil {
				ips = []netip.Addr{ip}
			} else {
				ips, err = net.DefaultResolver.LookupNetIP(ctx, "ip", host)
				if err != nil {
					return nil, err
				}
			}
			var last error
			for _, ip := range ips {
				if !publicIP(ip) && !(allowLoopback && ip.Unmap().IsLoopback() && (strings.EqualFold(strings.TrimSuffix(host, "."), "localhost") || parseErr == nil)) {
					continue
				}
				c, err := connect.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
				if err == nil {
					return c, nil
				}
				last = err
			}
			if last != nil {
				return nil, last
			}
			return nil, errors.New("no permitted address for host")
		},
	}
	return &fetcher{allowLoopback: allowLoopback, maxBody: maxBody, client: &http.Client{Transport: tr}}
}

func sameOrigin(a, b *url.URL) bool {
	port := func(u *url.URL) string {
		if u.Port() != "" {
			return u.Port()
		}
		if u.Scheme == "https" {
			return "443"
		}
		return "80"
	}
	return a.Scheme == b.Scheme && strings.EqualFold(a.Hostname(), b.Hostname()) && port(a) == port(b)
}

func (f *fetcher) get(ctx context.Context, raw string, stayAt *url.URL, follow bool) (*response, error) {
	res, _, err := f.getMeasured(ctx, raw, stayAt, follow)
	return res, err
}

func (f *fetcher) getMeasured(ctx context.Context, raw string, stayAt *url.URL, follow bool) (*response, int64, error) {
	u, err := checkedURL(raw, f.allowLoopback)
	if err != nil {
		return nil, 0, err
	}
	client := *f.client
	client.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if !follow {
			return http.ErrUseLastResponse
		}
		if len(via) >= 8 {
			return errors.New("redirect limit exceeded")
		}
		if stayAt != nil && !sameOrigin(stayAt, req.URL) {
			return errors.New("cross-origin redirect blocked")
		}
		clean, err := checkedURL(req.URL.String(), f.allowLoopback)
		if err == nil {
			req.URL = clean
		}
		return err
	}
	if stayAt != nil && !sameOrigin(stayAt, u) {
		return nil, 0, errors.New("cross-origin request blocked")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("User-Agent", "SpindleBrowser/0.1")
	r, err := client.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer r.Body.Close()
	if encoding := strings.TrimSpace(r.Header.Get("Content-Encoding")); encoding != "" && !strings.EqualFold(encoding, "identity") {
		return nil, 0, fmt.Errorf("unsupported response content encoding: %s", encoding)
	}
	if r.ContentLength > f.maxBody {
		return nil, 0, errors.New("response body limit exceeded")
	}
	b, err := io.ReadAll(io.LimitReader(r.Body, f.maxBody+1))
	if err != nil {
		return nil, int64(len(b)), err
	}
	if int64(len(b)) > f.maxBody {
		return nil, int64(len(b)), errors.New("response body limit exceeded")
	}
	return &response{url: r.Request.URL, status: r.StatusCode, header: r.Header, body: b}, int64(len(b)), nil
}

func (r *response) isHTML() error {
	if r.status < 200 || r.status >= 300 || r.status == 204 || r.status == 205 || r.status == 206 {
		return fmt.Errorf("HTTP %d", r.status)
	}
	contentType := r.header.Get("Content-Type")
	if contentType == "" {
		contentType = http.DetectContentType(r.body)
	}
	t, _, err := mime.ParseMediaType(contentType)
	if err != nil || t != "text/html" {
		return errors.New("response is not text/html")
	}
	return nil
}
