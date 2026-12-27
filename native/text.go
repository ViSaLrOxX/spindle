package native

import (
	"strings"
	"unicode"

	"golang.org/x/net/html"
)

const maxValue = 32 * 1024

func nodeHidden(n *html.Node) bool {
	for p := n; p != nil; p = p.Parent {
		if hidden(p) {
			return true
		}
	}
	return false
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
