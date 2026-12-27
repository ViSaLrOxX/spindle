package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"runtime"
	"sync"
	"time"

	"modernc.org/quickjs"
)

// spares keeps prepared engines ready so a page pays only for its own work.
type spares struct {
	ready chan *quickjs.VM
	stop  chan struct{}
	once  sync.Once
}

func newSpares(depth int) *spares {
	s := &spares{ready: make(chan *quickjs.VM, depth), stop: make(chan struct{})}
	for range depth {
		go s.fill()
	}
	return s
}

func (s *spares) fill() {
	for {
		vm, err := quickjs.NewVM()
		if err != nil {
			return
		}
		if err := prepare(vm); err != nil {
			vm.Close()
			return
		}
		select {
		case s.ready <- vm:
		case <-s.stop:
			vm.Close()
			return
		}
		select {
		case <-s.stop:
			return
		default:
		}
	}
}

func (s *spares) take() (*quickjs.VM, error) {
	select {
	case vm := <-s.ready:
		return vm, nil
	case <-time.After(3 * time.Second):
		return nil, fmt.Errorf("no spare engine available")
	}
}

func (s *spares) close() {
	s.once.Do(func() { close(s.stop) })
	for {
		select {
		case vm := <-s.ready:
			vm.Close()
		default:
			return
		}
	}
}

type request struct {
	Page string `json:"page"`
}

type reply struct {
	Status string            `json:"status"`
	Fields map[string]string `json:"fields,omitempty"`
	Error  string            `json:"error,omitempty"`
}

func serve(input io.Reader, output io.Writer) error {
	pool := newSpares(runtime.GOMAXPROCS(0) * 2)
	defer pool.close()
	reader := bufio.NewReader(input)
	writer := bufio.NewWriter(output)
	defer writer.Flush()
	for {
		line, err := reader.ReadBytes('\n')
		if len(line) == 0 && err != nil {
			return nil
		}
		var ask request
		if json.Unmarshal(line, &ask) != nil || !knownPage(ask.Page) {
			json.NewEncoder(writer).Encode(reply{Status: "declined", Error: "unknown page"})
			writer.Flush()
			if err != nil {
				return nil
			}
			continue
		}
		vm, err := pool.take()
		if err != nil {
			return err
		}
		fields, runErr := runPageWarm(vm, ask.Page)
		vm.Close()
		if runErr != nil {
			json.NewEncoder(writer).Encode(reply{Status: "declined", Error: runErr.Error()})
		} else {
			json.NewEncoder(writer).Encode(reply{Status: "ok", Fields: fields})
		}
		writer.Flush()
		if err != nil {
			return nil
		}
	}
}
