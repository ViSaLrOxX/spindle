package main

import (
	"context"
	"errors"
	"net/url"
	"strings"
	"sync"

	"golang.org/x/net/html"
)

// joinURL resolves a reference against the page address.
func joinURL(base, ref string) (string, error) {
	page, err := url.Parse(base)
	if err != nil {
		return "", err
	}
	next, err := url.Parse(ref)
	if err != nil {
		return "", err
	}
	resolved := page.ResolveReference(next)
	if resolved.Scheme != "http" && resolved.Scheme != "https" {
		return "", errors.New("only http and https resources are fetched")
	}
	return resolved.String(), nil
}

// scriptURLs lists the classic scripts a document loads, in document order,
// resolved against the page address. It stops at a small ceiling so a hostile
// page cannot turn one render into hundreds of fetches.
func scriptURLs(markup string, base string) []string {
	doc, err := html.Parse(strings.NewReader(markup))
	if err != nil {
		return nil
	}
	var found []string
	var walk func(*html.Node)
	walk = func(n *html.Node) {
		if len(found) >= 24 {
			return
		}
		if n.Type == html.ElementNode && n.Data == "script" {
			kind, src := "", ""
			for _, a := range n.Attr {
				switch a.Key {
				case "type":
					kind = strings.ToLower(strings.TrimSpace(a.Val))
				case "src":
					src = strings.TrimSpace(a.Val)
				}
			}
			classic := kind == "" || kind == "text/javascript" || kind == "application/javascript" || kind == "module"
			if classic && src != "" {
				if absolute, err := joinURL(base, src); err == nil {
					found = append(found, absolute)
				}
			}
		}
		if n.Type == html.ElementNode && n.Data == "link" {
			rel, href := "", ""
			for _, a := range n.Attr {
				switch a.Key {
				case "rel":
					rel = strings.ToLower(strings.TrimSpace(a.Val))
				case "href":
					href = strings.TrimSpace(a.Val)
				}
			}
			if strings.Contains(rel, "stylesheet") && href != "" {
				if absolute, err := joinURL(base, href); err == nil {
					found = append(found, absolute)
				}
			}
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c)
		}
	}
	walk(doc)
	return found
}

// fetchResources reads the listed scripts with the same fetcher and rules the
// rest of the render uses. A script that cannot be read is simply absent, and
// the page will decline rather than run without it.
func fetchResources(ctx context.Context, f *fetcher, urls []string) map[string]string {
	out := map[string]string{}
	var mu sync.Mutex
	total := 0
	slots := make(chan struct{}, 6)
	var group sync.WaitGroup
	for _, target := range urls {
		group.Add(1)
		go func(target string) {
			defer group.Done()
			select {
			case slots <- struct{}{}:
			case <-ctx.Done():
				return
			}
			defer func() { <-slots }()
			mu.Lock()
			full := total > 6<<20
			mu.Unlock()
			if full {
				return
			}
			res, err := f.get(ctx, target, nil, true)
			if err != nil || res.status != 200 || len(res.body) > 2<<20 {
				return
			}
			mu.Lock()
			defer mu.Unlock()
			if total+len(res.body) > 6<<20 {
				return
			}
			total += len(res.body)
			out[target] = string(res.body)
		}(target)
	}
	group.Wait()
	return out
}
