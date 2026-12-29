package native

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"

	"modernc.org/quickjs"
)

type script struct {
	Src      string `json:"src"`
	Text     string `json:"text"`
	Type     string `json:"type"`
	Defer    bool   `json:"defer"`
	NoModule bool   `json:"nomodule"`
}

// Resources holds the bodies the host fetched for this page, keyed by absolute
// URL. The worker never reaches the network itself.
type Resources map[string]string

func resolve(base, ref string) (string, error) {
	if strings.HasPrefix(ref, "http://") || strings.HasPrefix(ref, "https://") {
		return ref, nil
	}
	if strings.HasPrefix(ref, "//") {
		return "http:" + ref, nil
	}
	if strings.Contains(ref, ":") {
		return "", fmt.Errorf("unsupported scheme in %q", ref)
	}
	origin, path := "", ref
	if at := strings.Index(base, "://"); at >= 0 {
		rest := base[at+3:]
		slash := strings.Index(rest, "/")
		if slash < 0 {
			origin, path = base, "/"
		} else {
			origin, path = base[:at+3]+rest[:slash], rest[slash:]
		}
	}
	if i := strings.IndexAny(path, "?#"); i >= 0 {
		path = path[:i]
	}
	if strings.HasPrefix(ref, "/") {
		return origin + ref, nil
	}
	directory := path[:strings.LastIndex(path, "/")+1]
	joined := directory + ref
	stack := []string{}
	for _, piece := range strings.Split(joined, "/") {
		switch piece {
		case "", ".":
			continue
		case "..":
			if len(stack) > 0 {
				stack = stack[:len(stack)-1]
			}
		default:
			stack = append(stack, piece)
		}
	}
	return origin + "/" + strings.Join(stack, "/"), nil
}

// splitAddress gives the shim the page's real origin and path, so relative
// resolution and location.href match the address the host fetched.
func splitAddress(base string) (string, string) {
	at := strings.Index(base, "://")
	if at < 0 {
		return "http://spindle.native", "/"
	}
	rest := base[at+3:]
	slash := strings.Index(rest, "/")
	if slash < 0 {
		return base, "/"
	}
	return base[:at+3] + rest[:slash], rest[slash:]
}

func run(vm *quickjs.VM, base, page string, job Page) (string, error) {
	resources := job.Resources
	if resources == nil {
		resources = Resources{}
	}
	// Building the document into the DOM costs about 1.2 ms per kilobyte at
	// the sizes real pages reach, so a document past this size cannot finish
	// setup inside the budget. Declining it here spends a millisecond instead
	// of the whole budget on a page the lane cannot answer.
	if len(page) > maxSetupBytes {
		return "", fmt.Errorf("document is %d KB, past the %d KB this engine can set up within its %v budget", len(page)>>10, maxSetupBytes>>10, budget)
	}
	deadline := time.Now().Add(budget)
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
			return nil, nil
		}
		if body, ok := resources[target]; ok {
			return body, nil
		}
		if job.Fetch != nil {
			if held, ok := job.Fetch(target); ok {
				return held.Body, nil
			}
		}
		return nil, nil
	}); err != nil {
		return "", err
	}
	if err := vm.RegisterHostFunc("__locale", func(args []any) (any, error) {
		for _, name := range []string{"SPINDLE_HOST_LOCALE", "LC_ALL", "LC_TIME", "LANG"} {
			if value := os.Getenv(name); value != "" {
				return value, nil
			}
		}
		return "C", nil
	}); err != nil {
		return "", err
	}
	if err := vm.RegisterHostFunc("__type", func(args []any) (any, error) {
		if len(args) != 1 {
			return nil, errors.New("one path expected")
		}
		ref, ok := args[0].(string)
		if !ok {
			return nil, errors.New("path must be a string")
		}
		target, err := resolve(base, ref)
		if err != nil {
			return "", nil
		}
		if job.Fetch != nil {
			if held, ok := job.Fetch(target); ok {
				return held.Type, nil
			}
		}
		return "", nil
	}); err != nil {
		return "", err
	}
	inline := map[string]string{}
	vm.SetModuleLoader(func(_ *quickjs.VM, module string) (string, error) {
		if code, ok := inline[module]; ok {
			return code, nil
		}
		if body, ok := resources[module]; ok {
			return body, nil
		}
		if job.Fetch != nil {
			if held, ok := job.Fetch(module); ok {
				return held.Body, nil
			}
		}
		return "", errors.New("module not available")
	}, func(_ *quickjs.VM, from, to string) (string, error) {
		if !strings.Contains(from, "://") || strings.HasPrefix(from, "<") {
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
	origin, path := splitAddress(base)
	if _, err := call("__boot", page, origin, path); err != nil {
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
	runOne := func(s script) error {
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
			body, ok := resources[file]
			if !ok && job.Fetch != nil {
				if held, heldOK := job.Fetch(file); heldOK {
					body, ok = held.Body, true
				}
			}
			if !ok {
				return fmt.Errorf("script %s was not fetched", s.Src)
			}
			code = body
		}
		if !module {
			if _, err := call("__enter"); err != nil {
				return err
			}
			err := eval(code, quickjs.EvalGlobal)
			if _, leaveErr := call("__leave"); leaveErr != nil {
				return leaveErr
			}
			return err
		}
		if s.Src == "" {
			file = base + "#inline.mjs"
			inline[file] = code
		}
		return eval(fmt.Sprintf("import %q;", file), quickjs.EvalModule)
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
			// A script that throws is recorded and the page carries on, which
			// is what a browser does: the rest of the document still renders.
			// The error is remembered so the lane declines rather than answer
			// from a page that stopped halfway through its own script.
			if scriptErr := runOne(s); scriptErr != nil {
				_, _ = call("__fail", scriptErr.Error())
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
	for range 10000 {
		if err := drain(); err != nil {
			return "", fmt.Errorf("job: %w", err)
		}
		more, err := call("__tick")
		if err != nil {
			return "", fmt.Errorf("timer: %w", err)
		}
		if again, _ := more.(bool); !again {
			break
		}
	}
	failures, err := call("__failures")
	if err != nil {
		return "", err
	}
	if s, _ := failures.(string); s != "" {
		return "", errors.New("page error: " + s)
	}
	clocked, err := call("__clocked")
	if err != nil {
		return "", err
	}
	if sensitive, _ := clocked.(bool); sensitive {
		return "", errors.New("page reads the wall clock, which this lane fakes")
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
