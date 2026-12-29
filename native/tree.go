package native

import (
	"encoding/json"
	"strings"

	"golang.org/x/net/html"
)

// treePrefix marks a document handed to the shim as a token stream rather than
// markup. The shim builds its document from the tokens the Go parser already
// produced instead of parsing the markup a second time in JavaScript.
const treePrefix = "\u0001"

type treeToken []any

// treePayload encodes the parsed document as a flat token stream:
// {1, tag, name, value, ...} opens an element, {2} closes it, {3, text} is a
// text node, {4, text} a comment and {5, name} a doctype.
func treePayload(root *html.Node) (string, error) {
	tokens := make([]treeToken, 0, 1024)
	var walk func(*html.Node, bool)
	walk = func(n *html.Node, top bool) {
		switch n.Type {
		case html.ElementNode:
			open := treeToken{1, n.Data}
			for _, a := range n.Attr {
				open = append(open, a.Key, a.Val)
			}
			tokens = append(tokens, open)
			for c := n.FirstChild; c != nil; c = c.NextSibling {
				walk(c, false)
			}
			tokens = append(tokens, treeToken{2})
		case html.TextNode:
			if n.Data != "" {
				tokens = append(tokens, treeToken{3, n.Data})
			}
		case html.CommentNode:
			tokens = append(tokens, treeToken{4, n.Data})
		case html.DoctypeNode:
			tokens = append(tokens, treeToken{5, n.Data})
		default:
			for c := n.FirstChild; c != nil; c = c.NextSibling {
				walk(c, top)
			}
		}
	}
	walk(root, true)
	body, err := json.Marshal(tokens)
	if err != nil {
		return "", err
	}
	var out strings.Builder
	out.Grow(len(body) + 1)
	out.WriteString(treePrefix)
	out.Write(body)
	return out.String(), nil
}

// treeFrom is the document size above which the shim builds from the token
// stream instead of parsing markup again. Below it the markup path is cheaper:
// the stream costs a little on both sides of the pipe, and small documents
// parse in JavaScript in less time than that costs. 32 KB is above every page
// in the fixture corpus (the largest is 840 bytes) and well below the sizes
// where the stream measured faster.
const treeFrom = 32 << 10

// useTree reports whether a document of this size takes the token stream.
func useTree(size int) bool { return size >= treeFrom }
