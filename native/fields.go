package native

import (
	"errors"
	"strings"

	"github.com/andybalholm/cascadia"
	"golang.org/x/net/html"
)

func fieldsFrom(markup string, spec map[string]string) (map[string]string, error) {
	doc, err := html.Parse(strings.NewReader(markup))
	if err != nil {
		return nil, err
	}
	fields := map[string]string{}
	for key, query := range spec {
		selector, err := cascadia.ParseGroup(query)
		if err != nil {
			return nil, err
		}
		found := false
		for _, node := range cascadia.QueryAll(doc, selector) {
			if nodeHidden(node) {
				continue
			}
			value, truncated := textAt(node, maxValue)
			if !truncated && value != "" {
				fields[key] = value
			}
			found = true
			break
		}
		if !found {
			return nil, errors.New("no element matched " + query)
		}
	}
	return fields, nil
}
