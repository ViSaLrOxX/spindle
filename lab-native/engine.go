package main

import (
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"path"
	"strings"
	"time"

	"github.com/andybalholm/cascadia"
	"golang.org/x/net/html"
	"modernc.org/quickjs"
)

//go:embed pages gen
var bundle embed.FS

//go:embed js/shim.js
var shim string

const origin = "http://spindle.lab"

func knownPage(name string) bool {
	if name == "" || strings.ContainsAny(name, "/.\\") {
		return false
	}
	_, err := fs.Stat(bundle, "pages/"+name+".html")
	return err == nil
}

func source(urlPath string) ([]byte, error) {
	if rest, ok := strings.CutPrefix(urlPath, "/_lib/"); ok {
		return bundle.ReadFile("gen/" + rest)
	}
	clean := strings.TrimPrefix(path.Clean(urlPath), "/")
	if clean == "pages/specs.json" || (strings.HasSuffix(clean, ".html") && !strings.HasPrefix(clean, "pages/")) {
		return nil, errors.New("not a page resource")
	}
	if strings.HasPrefix(clean, "pages/") && strings.HasSuffix(clean, ".html") {
		return nil, errors.New("a page can only read its own markup")
	}
	return bundle.ReadFile(clean)
}

func pageFiles(name string) (map[string][]byte, error) {
	entries, err := bundle.ReadDir("pages")
	if err != nil {
		return nil, err
	}
	files := map[string][]byte{}
	for _, entry := range entries {
		file := entry.Name()
		if file == "specs.json" || (strings.HasSuffix(file, ".html") && file != name+".html") {
			continue
		}
		data, err := bundle.ReadFile("pages/" + file)
		if err != nil {
			return nil, err
		}
		files["/pages/"+file] = data
	}
	index := string(files["/pages/"+name+".html"])
	libs, err := bundle.ReadDir("gen")
	if err != nil {
		return nil, err
	}
	for _, lib := range libs {
		if strings.Contains(index, "/_lib/"+lib.Name()) {
			data, err := bundle.ReadFile("gen/" + lib.Name())
			if err != nil {
				return nil, err
			}
			files["/_lib/"+lib.Name()] = data
		}
	}
	return files, nil
}

type script struct {
	Src      string `json:"src"`
	Text     string `json:"text"`
	Type     string `json:"type"`
	Defer    bool   `json:"defer"`
	NoModule bool   `json:"nomodule"`
}

func resolve(base, ref string) (string, error) {
	switch {
	case strings.HasPrefix(ref, "/"):
		return path.Clean(ref), nil
	case strings.Contains(ref, ":"):
		return "", fmt.Errorf("remote script or module %q", ref)
	}
	return path.Join(path.Dir(base), ref), nil
}

func runPageWarm(vm *quickjs.VM, name string) (map[string]string, error) {
	base := "/pages/" + name + ".html"
	page, err := bundle.ReadFile("pages/" + name + ".html")
	if err != nil {
		return nil, err
	}
	specData, err := bundle.ReadFile("pages/specs.json")
	if err != nil {
		return nil, err
	}
	specs := map[string]map[string]string{}
	if err := json.Unmarshal(specData, &specs); err != nil {
		return nil, err
	}
	spec, ok := specs[name]
	if !ok {
		return nil, errors.New("page has no field list")
	}
	parsed, err := html.Parse(strings.NewReader(string(page)))
	if err != nil {
		return nil, err
	}
	var normalised strings.Builder
	if err := html.Render(&normalised, parsed); err != nil {
		return nil, err
	}
	markup, err := render(vm, base, normalised.String())
	if err != nil {
		return nil, err
	}
	return fieldsFrom(markup, spec)
}

func runPage(name string) (map[string]string, error) {
	base := "/pages/" + name + ".html"
	page, err := bundle.ReadFile("pages/" + name + ".html")
	if err != nil {
		return nil, err
	}
	specData, err := bundle.ReadFile("pages/specs.json")
	if err != nil {
		return nil, err
	}
	specs := map[string]map[string]string{}
	if err := json.Unmarshal(specData, &specs); err != nil {
		return nil, err
	}
	spec, ok := specs[name]
	if !ok {
		return nil, errors.New("page has no field list")
	}
	parsed, err := html.Parse(strings.NewReader(string(page)))
	if err != nil {
		return nil, err
	}
	var normalised strings.Builder
	if err := html.Render(&normalised, parsed); err != nil {
		return nil, err
	}
	markup, err := render(nil, base, normalised.String())
	if err != nil {
		return nil, err
	}
	return fieldsFrom(markup, spec)
}

func prepare(vm *quickjs.VM) error {
	dom, err := bundle.ReadFile("gen/dom.qbc")
	if err != nil {
		return err
	}
	if _, err := vm.EvalBytecode(dom); err != nil {
		return fmt.Errorf("runtime setup: %w", err)
	}
	value, err := vm.EvalValue(shim, quickjs.EvalGlobal)
	if err != nil {
		return fmt.Errorf("runtime setup: %w", err)
	}
	value.Free()
	return nil
}

func render(warm *quickjs.VM, base, page string) (string, error) {
	vm := warm
	if vm == nil {
		var err error
		if vm, err = quickjs.NewVM(); err != nil {
			return "", err
		}
		defer vm.Close()
		if err := prepare(vm); err != nil {
			return "", err
		}
	}
	vm.SetMemoryLimit(256 << 20)
	deadline := time.Now().Add(800 * time.Millisecond)
	arm := func() error {
		left := time.Until(deadline)
		if left <= 0 {
			return errors.New("page ran past its time budget")
		}
		return vm.SetEvalTimeout(left)
	}
	if err := vm.RegisterHostFunc("__read", func(args []any) (any, error) {
		if len(args) != 1 {
			return nil, errors.New("one path expected")
		}
		ref, ok := args[0].(string)
		if !ok {
			return nil, errors.New("path must be a string")
		}
		target, err := resolve(base, ref)
		if err != nil {
			return nil, err
		}
		data, err := source(target)
		if err != nil {
			return nil, nil
		}
		return string(data), nil
	}); err != nil {
		return "", err
	}
	inline := map[string]string{}
	vm.SetModuleLoader(func(_ *quickjs.VM, module string) (string, error) {
		if code, ok := inline[module]; ok {
			return code, nil
		}
		data, err := source(module)
		return string(data), err
	}, func(_ *quickjs.VM, from, to string) (string, error) {
		if !strings.HasPrefix(from, "/") || strings.HasPrefix(from, "<") {
			from = base
		}
		return resolve(from, to)
	})
	eval := func(code string, mode int) error {
		if err := arm(); err != nil {
			return err
		}
		value, err := vm.EvalValue(code, mode)
		if err != nil {
			return err
		}
		value.Free()
		return nil
	}
	drain := func() error {
		if err := arm(); err != nil {
			return err
		}
		_, err := vm.ExecutePendingJobs()
		return err
	}
	call := func(name string, args ...any) (any, error) {
		if err := arm(); err != nil {
			return nil, err
		}
		return vm.Call(name, args...)
	}
	if _, err := call("__boot", page, origin, base); err != nil {
		return "", fmt.Errorf("document setup: %w", err)
	}
	listed, err := call("__scripts")
	if err != nil {
		return "", err
	}
	text, ok := listed.(string)
	if !ok {
		return "", errors.New("script list unavailable")
	}
	var scripts []script
	if err := json.Unmarshal([]byte(text), &scripts); err != nil {
		return "", err
	}
	run := func(s script) error {
		if s.NoModule {
			return nil
		}
		module := s.Type == "module"
		if !module && s.Type != "" && s.Type != "text/javascript" && s.Type != "application/javascript" {
			return nil
		}
		code := s.Text
		file := base
		if s.Src != "" {
			if file, err = resolve(base, s.Src); err != nil {
				return err
			}
			data, err := source(file)
			if err != nil {
				return fmt.Errorf("missing script %s", s.Src)
			}
			code = string(data)
		}
		if !module {
			return eval(code, quickjs.EvalGlobal)
		}
		if s.Src == "" {
			file = strings.TrimSuffix(base, ".html") + ".inline.mjs"
			inline[file] = code
		}
		if err := eval(fmt.Sprintf("import %q;", file), quickjs.EvalModule); err != nil {
			return err
		}
		return nil
	}
	later := func(s script) bool { return s.Type == "module" || s.Defer }
	for _, deferred := range []bool{false, true} {
		if deferred {
			if _, err := call("__ready", "interactive"); err != nil {
				return "", err
			}
		}
		for _, s := range scripts {
			if later(s) != deferred {
				continue
			}
			if err := run(s); err != nil {
				return "", fmt.Errorf("script: %w", err)
			}
			if err := drain(); err != nil {
				return "", fmt.Errorf("job: %w", err)
			}
		}
	}
	if _, err := call("__ready", "complete"); err != nil {
		return "", err
	}
	if err := drain(); err != nil {
		return "", fmt.Errorf("job: %w", err)
	}
	done := false
	for range 10000 {
		if err := drain(); err != nil {
			return "", fmt.Errorf("job: %w", err)
		}
		state, err := call("__done")
		if err != nil {
			return "", err
		}
		if done, _ = state.(bool); done {
			break
		}
		more, err := call("__tick")
		if err != nil {
			return "", fmt.Errorf("timer: %w", err)
		}
		if again, _ := more.(bool); !again {
			break
		}
	}
	if done {
		if _, err := call("__settle"); err != nil {
			return "", fmt.Errorf("settle: %w", err)
		}
		if err := drain(); err != nil {
			return "", fmt.Errorf("job: %w", err)
		}
	}
	failures, err := call("__failures")
	if err != nil {
		return "", err
	}
	if s, _ := failures.(string); s != "" {
		return "", errors.New("page error: " + s)
	}
	if !done {
		return "", errors.New("page never reported that it finished")
	}
	out, err := call("__html")
	if err != nil {
		return "", err
	}
	markup, ok := out.(string)
	if !ok || len(markup) > 1<<20 {
		return "", errors.New("document could not be serialized within limits")
	}
	return markup, nil
}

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
		for _, node := range cascadia.QueryAll(doc, selector) {
			if !nodeHidden(node) {
				value, truncated := textAt(node, maxValue)
				if !truncated && value != "" {
					fields[key] = value
				}
				break
			}
		}
		if _, ok := fields[key]; !ok {
			return nil, fmt.Errorf("field %q is missing", key)
		}
	}
	return fields, nil
}
