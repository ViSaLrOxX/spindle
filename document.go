package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"sort"
	"strings"
	"unicode"

	"github.com/andybalholm/cascadia"
	"golang.org/x/net/html"
	"golang.org/x/net/html/charset"
)

const maxFields = 64
const maxValue = 32 * 1024
const maxLinks = 512
const maxDOM = 200000

type rule struct {
	key      string
	selector cascadia.SelectorGroup
}

type link struct {
	URL           string `json:"url"`
	Text          string `json:"text"`
	TextTruncated bool   `json:"text_truncated,omitempty"`
}

type snapshot struct {
	URL             string         `json:"url"`
	Mode            string         `json:"mode"`
	Status          int            `json:"status"`
	Title           string         `json:"title"`
	TitleTruncated  bool           `json:"title_truncated"`
	Text            string         `json:"text"`
	TextTruncated   bool           `json:"text_truncated"`
	Links           []link         `json:"links"`
	LinksTruncated  bool           `json:"links_truncated"`
	Fields          map[string]any `json:"fields"`
	FieldsTruncated []string       `json:"fields_truncated"`
	SHA256          string         `json:"body_sha256"`
	Bytes           int            `json:"bytes"`
}

func compileSpec(spec map[string]string) ([]rule, error) {
	if len(spec) > maxFields {
		return nil, fmt.Errorf("at most %d fields", maxFields)
	}
	keys := make([]string, 0, len(spec))
	for k := range spec {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	rules := make([]rule, 0, len(spec))
	for _, k := range keys {
		if len(k) == 0 || len(k) > 80 || len(spec[k]) == 0 || len(spec[k]) > 256 {
			return nil, errors.New("invalid field or selector length")
		}
		selector, err := cascadia.ParseGroup(spec[k])
		if err != nil {
			return nil, fmt.Errorf("selector for %q: %w", k, err)
		}
		rules = append(rules, rule{key: k, selector: selector})
	}
	return rules, nil
}

func attr(n *html.Node, name string) (string, bool) {
	for _, a := range n.Attr {
		if a.Namespace == "" && a.Key == name {
			return a.Val, true
		}
	}
	return "", false
}

func hidden(n *html.Node) bool {
	if n.Type != html.ElementNode {
		return false
	}
	switch n.Data {
	case "script", "style", "template", "iframe":
		return true
	}
	_, ok := attr(n, "hidden")
	return ok
}

func blocklike(s string) bool {
	switch s {
	case "address", "option", "summary", "article", "aside", "blockquote", "br", "caption", "dd", "div", "dl", "dt", "fieldset", "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "li", "main", "nav", "ol", "p", "pre", "section", "table", "tbody", "td", "th", "thead", "tr", "ul":
		return true
	}
	return false
}

func textAt(root *html.Node, limit int) (string, bool) {
	if root == nil {
		return "", false
	}
	var text strings.Builder
	stack := []*html.Node{root}
	space := false
	for len(stack) > 0 {
		n := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		if n == nil {
			space = true
			continue
		}
		if hidden(n) {
			continue
		}
		if n.Type == html.TextNode {
			for _, r := range n.Data {
				if unicode.IsSpace(r) {
					space = true
					continue
				}
				before := text.Len()
				if space && before > 0 {
					text.WriteByte(' ')
				}
				space = false
				text.WriteRune(r)
				if text.Len() > limit {
					return text.String()[:before], true
				}
			}
		} else {
			if n.Type == html.ElementNode && blocklike(n.Data) {
				space = true
				stack = append(stack, nil)
			}
			for c := n.LastChild; c != nil; c = c.PrevSibling {
				stack = append(stack, c)
			}
		}
	}
	return text.String(), false
}

func walk(ctx context.Context, root *html.Node, apply func(*html.Node)) error {
	stack := []*html.Node{root}
	count := 0
	for len(stack) > 0 {
		n := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		count++
		if count&1023 == 0 {
			if err := ctx.Err(); err != nil {
				return err
			}
		}
		if count > maxDOM {
			return errors.New("DOM node limit exceeded")
		}
		if n.Type == html.ElementNode {
			apply(n)
		}
		for c := n.LastChild; c != nil; c = c.PrevSibling {
			stack = append(stack, c)
		}
	}
	return nil
}

func parsePageWithMode(ctx context.Context, body []byte, contentType string, scripting bool) (*html.Node, error) {
	reader, err := charset.NewReader(contextReader{ctx: ctx, reader: bytes.NewReader(body)}, contentType)
	if err != nil {
		return nil, err
	}
	return html.ParseWithOptions(reader, html.ParseOptionEnableScripting(scripting))
}

func nodeHidden(n *html.Node) bool {
	for p := n; p != nil; p = p.Parent {
		if hidden(p) {
			return true
		}
	}
	return false
}

func extract(ctx context.Context, doc *html.Node, rules []rule) (map[string]any, error) {
	data, _, err := extractWithLimits(ctx, doc, rules)
	return data, err
}

func extractWithLimits(ctx context.Context, doc *html.Node, rules []rule) (map[string]any, []string, error) {
	datum := make(map[string]any, len(rules))
	limits := make([]string, 0)
	for _, field := range rules {
		datum[field.key] = nil
	}
	pending := append([]rule(nil), rules...)
	err := walk(ctx, doc, func(n *html.Node) {
		for i := 0; i < len(pending); {
			field := pending[i]
			if !field.selector.Match(n) || nodeHidden(n) {
				i++
				continue
			}
			var truncated bool
			datum[field.key], truncated = textAt(n, maxValue)
			if truncated {
				limits = append(limits, field.key)
			}
			last := len(pending) - 1
			pending[i] = pending[last]
			pending = pending[:last]
		}
	})
	sort.Strings(limits)
	return datum, limits, err
}

func collect(r *response, mode string, rules []rule) (snapshot, error) {
	return collectWithContext(context.Background(), r, mode, rules)
}

func parseRenderedPage(ctx context.Context, r *response) (*html.Node, error) {
	doc, err := parsePageWithMode(ctx, r.body, r.header.Get("Content-Type"), true)
	if err != nil {
		return nil, err
	}
	var alternatives []*html.Node
	if err := walk(ctx, doc, func(n *html.Node) {
		if n.Data == "noscript" && n.Parent != nil {
			alternatives = append(alternatives, n)
		}
	}); err != nil {
		return nil, err
	}
	for _, n := range alternatives {
		n.Parent.RemoveChild(n)
	}
	return doc, nil
}

func collectWithContext(ctx context.Context, r *response, mode string, rules []rule) (snapshot, error) {
	var doc *html.Node
	var err error
	if mode == "rendered" {
		doc, err = parseRenderedPage(ctx, r)
	} else {
		doc, err = parsePageWithMode(ctx, r.body, r.header.Get("Content-Type"), false)
	}
	if err != nil {
		return snapshot{}, err
	}
	fields, limits, err := extractWithLimits(ctx, doc, rules)
	if err != nil {
		return snapshot{}, err
	}
	var title, body, baseNode *html.Node
	anchors := make([]*html.Node, 0)
	if err := walk(ctx, doc, func(n *html.Node) {
		switch n.Data {
		case "title":
			if title == nil && n.Namespace == "" && n.Parent != nil && n.Parent.Data == "head" {
				title = n
			}
		case "body":
			if body == nil {
				body = n
			}
		case "base":
			if _, ok := attr(n, "href"); ok && baseNode == nil && n.Namespace == "" && !nodeHidden(n) {
				baseNode = n
			}
		case "a", "area":
			if !nodeHidden(n) {
				anchors = append(anchors, n)
			}
		}
	}); err != nil {
		return snapshot{}, err
	}
	base := r.url
	if baseNode != nil {
		href, _ := attr(baseNode, "href")
		if u, e := base.Parse(href); e == nil && (u.Scheme == "http" || u.Scheme == "https") && u.User == nil {
			base = u
		}
	}
	links := make([]link, 0)
	seen := make(map[string]bool)
	more := false
	for _, n := range anchors {
		href, ok := attr(n, "href")
		if !ok {
			continue
		}
		u, err := base.Parse(strings.TrimSpace(href))
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil || u.Hostname() == "" {
			continue
		}
		str := u.String()
		if seen[str] || len(str) > 8192 {
			continue
		}
		if len(links) == maxLinks {
			more = true
			break
		}
		seen[str] = true
		text, limit := textAt(n, 512)
		links = append(links, link{URL: str, Text: text, TextTruncated: limit})
	}
	titleText, titleTruncated := textAt(title, 512)
	bodyText, truncated := textAt(body, 64*1024)
	digest := sha256.Sum256(r.body)
	return snapshot{URL: r.url.String(), Mode: mode, Status: r.status, Title: titleText, TitleTruncated: titleTruncated, Text: bodyText, TextTruncated: truncated, Links: links, LinksTruncated: more, Fields: fields, FieldsTruncated: limits, SHA256: hex.EncodeToString(digest[:]), Bytes: len(r.body)}, nil
}

func serialized(ctx context.Context, r *response) (string, error) {
	n, err := parsePageWithMode(ctx, r.body, r.header.Get("Content-Type"), false)
	if err != nil {
		return "", err
	}
	if err := walk(ctx, n, func(node *html.Node) {
		if node.Data != "meta" || node.Namespace != "" {
			return
		}
		for i := range node.Attr {
			if node.Attr[i].Namespace != "" {
				continue
			}
			if node.Attr[i].Key == "charset" {
				node.Attr[i].Val = "utf-8"
			}
		}
		if equiv, ok := attr(node, "http-equiv"); ok && strings.EqualFold(strings.TrimSpace(equiv), "content-type") {
			for i := range node.Attr {
				if node.Attr[i].Namespace == "" && node.Attr[i].Key == "content" {
					node.Attr[i].Val = "text/html; charset=utf-8"
				}
			}
		}
	}); err != nil {
		return "", err
	}
	var b bytes.Buffer
	if err := html.Render(io.Writer(&b), n); err != nil {
		return "", err
	}
	return b.String(), nil
}

func addedLinks(a, b []link) []link {
	set := make(map[string]bool, len(a))
	for _, l := range a {
		set[l.URL] = true
	}
	result := make([]link, 0)
	for _, l := range b {
		if !set[l.URL] {
			result = append(result, l)
		}
	}
	return result
}

type labelDelta struct {
	URL    string `json:"url"`
	Before string `json:"before"`
	After  string `json:"after"`
}

func incompleteLinks(p snapshot) bool {
	if p.LinksTruncated {
		return true
	}
	for _, item := range p.Links {
		if item.TextTruncated {
			return true
		}
	}
	return false
}

func labelChanges(before, after []link) []labelDelta {
	labels := make(map[string]string, len(before))
	for _, l := range before {
		labels[l.URL] = l.Text
	}
	result := make([]labelDelta, 0)
	for _, l := range after {
		if old, found := labels[l.URL]; found && old != l.Text {
			result = append(result, labelDelta{URL: l.URL, Before: old, After: l.Text})
		}
	}
	return result
}

func mergeFieldLimits(a, b snapshot) []string {
	set := make(map[string]bool)
	for _, key := range a.FieldsTruncated {
		set[key] = true
	}
	for _, key := range b.FieldsTruncated {
		set[key] = true
	}
	merged := make([]string, 0, len(set))
	for key := range set {
		merged = append(merged, key)
	}
	sort.Strings(merged)
	return merged
}

type contextReader struct {
	ctx    context.Context
	reader io.Reader
}

func (r contextReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.reader.Read(p)
}
