// Package native runs a page's scripts in an embedded JavaScript engine and
// extracts fields from the resulting document. It is a fast lane for pages
// whose answer does not need layout, and it declines anything it cannot answer
// rather than returning a guess.
package native

import (
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"golang.org/x/net/html"
	"modernc.org/quickjs"
	"modernc.org/quickjs/intl"
)

// The DOM bundle is generated, not authored: run native/build.sh once before
// building. It is not committed, because it is a minified build product.
//
//go:embed gen/dom.qbc gen/shim.qbc
var assets embed.FS

const (
	// origin is the address the page sees. It is not reachable.
	origin = "http://spindle.native"
	// budget bounds one page from the first script to the last answer.
	budget = 800 * time.Millisecond
	// maxSetupBytes is the largest document whose DOM build fits in budget at
	// the measured setup rate of about 1.2 ms per kilobyte. It is deliberately
	// above the measured crossover (a 300 KB document sets up in 699 ms, a
	// 600 KB one takes 1113 ms) so no page that could finish is turned away.
	maxSetupBytes = 512 << 10
)

// Resource is a file the page asked for, with the type the host received it
// as. The type decides whether a browser would apply it as a stylesheet.
type Resource struct {
	Body string
	Type string
}

// Page is one job: the fetched document, the address it came from and the
// selectors to answer.
type Page struct {
	HTML      string
	URL       string
	Fields    map[string]string
	Resources Resources `json:"-"`
	// Fetch asks the host for a file the page reads. It is only used when the
	// file is not already in Resources; a nil hook means the page declines.
	Fetch func(string) (Resource, bool) `json:"-"`
}

// Render runs the page and returns one value per requested field. An error
// means the page cannot be answered here and the caller should use the browser.
func Render(page Page) (map[string]string, error) {
	vm, err := quickjs.NewVM()
	if err != nil {
		return nil, err
	}
	defer vm.Close()
	if err := Prepare(vm); err != nil {
		return nil, err
	}
	return RenderOn(vm, page)
}

// NewEngine returns a prepared engine ready to take a page.
func NewEngine() (*quickjs.VM, error) {
	vm, err := quickjs.NewVM()
	if err != nil {
		return nil, err
	}
	if err := Prepare(vm); err != nil {
		vm.Close()
		return nil, err
	}
	return vm, nil
}

// Prepare installs the DOM library and the page shim in a fresh engine, so a
// caller can keep prepared engines ready and pay only for the page itself.
func Prepare(vm *quickjs.VM) error {
	vm.SetMemoryLimit(256 << 20)
	dom, err := assets.ReadFile("gen/dom.qbc")
	if err != nil {
		return err
	}
	if _, err := vm.EvalBytecode(dom); err != nil {
		return fmt.Errorf("runtime setup: %w", err)
	}
	if err := intl.Register(vm); err != nil {
		return fmt.Errorf("intl: %w", err)
	}
	page, err := assets.ReadFile("gen/shim.qbc")
	if err != nil {
		return err
	}
	if _, err := vm.EvalBytecode(page); err != nil {
		return fmt.Errorf("runtime setup: %w", err)
	}
	return nil
}

// RenderOn runs a page on a prepared engine. The engine is left dirty and
// should be discarded afterwards.
func RenderOn(vm *quickjs.VM, page Page) (map[string]string, error) {
	if len(page.Fields) == 0 {
		return nil, errors.New("no fields requested")
	}
	parsed, err := html.Parse(strings.NewReader(page.HTML))
	if err != nil {
		return nil, err
	}
	var normalised strings.Builder
	if err := html.Render(&normalised, parsed); err != nil {
		return nil, err
	}
	document := normalised.String()
	if useTree(len(document)) {
		if payload, err := treePayload(parsed); err == nil {
			document = payload
		}
	}
	markup, err := run(vm, page.URL, document, page)
	if err != nil {
		return nil, err
	}
	return fieldsFrom(markup, page.Fields)
}

// Document runs the page and returns the serialized result, so the caller can
// extract with the same code the browser lane uses.
func Document(vm *quickjs.VM, page Page) (string, error) {
	parsed, err := html.Parse(strings.NewReader(page.HTML))
	if err != nil {
		return "", err
	}
	var normalised strings.Builder
	if err := html.Render(&normalised, parsed); err != nil {
		return "", err
	}
	document := normalised.String()
	if useTree(len(document)) {
		if payload, err := treePayload(parsed); err == nil {
			document = payload
		}
	}
	return run(vm, page.URL, document, page)
}

// Extract answers the requested fields from an already-rendered document.
func Extract(markup string, fields map[string]string) (map[string]string, error) {
	return fieldsFrom(markup, fields)
}

// Marshal and Unmarshal keep the wire format in one place.
func Marshal(page Page) ([]byte, error) { return json.Marshal(page) }

func Unmarshal(data []byte) (Page, error) {
	var page Page
	err := json.Unmarshal(data, &page)
	return page, err
}
