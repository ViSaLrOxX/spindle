package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"io"
	"sync"

	"modernc.org/quickjs"

	"spindle.local/browser/native"
)

// The worker speaks one JSON request and one JSON reply per line. It runs as a
// separate process inside its own namespaces and never opens a socket or a
// file: everything it may read arrives in the request.

type nativeRequest struct {
	ID        string            `json:"id,omitempty"`
	HTML      string            `json:"html"`
	URL       string            `json:"url"`
	Fields    map[string]string `json:"fields"`
	Resources map[string]string `json:"resources,omitempty"`
}

type nativeReply struct {
	ID     string            `json:"id,omitempty"`
	Status string            `json:"status"`
	Fields map[string]string `json:"fields,omitempty"`
	Markup string            `json:"markup,omitempty"`
	Error  string            `json:"error,omitempty"`
}

type engines struct {
	ready chan *quickjs.VM
	stop  chan struct{}
	once  sync.Once
}

type resourceRequest struct {
	Need string `json:"need"`
}

type resourceAnswer struct {
	Body *string `json:"body"`
	Type *string `json:"type"`
}

// askHost reads a file the page wants through the host, so the worker itself
// never touches the network or the filesystem.
func askHost(reader *bufio.Reader, writer *bufio.Writer) func(string) (native.Resource, bool) {
	return func(target string) (native.Resource, bool) {
		if err := json.NewEncoder(writer).Encode(resourceRequest{Need: target}); err != nil {
			return native.Resource{}, false
		}
		if err := writer.Flush(); err != nil {
			return native.Resource{}, false
		}
		line, err := reader.ReadBytes('\n')
		if err != nil && len(line) == 0 {
			return native.Resource{}, false
		}
		var answer resourceAnswer
		if json.Unmarshal(line, &answer) != nil || answer.Body == nil {
			return native.Resource{}, false
		}
		held := native.Resource{Body: *answer.Body}
		if answer.Type != nil {
			held.Type = *answer.Type
		}
		return held, true
	}
}

func nativeWorker(input io.Reader, output io.Writer) error {
	// One engine is prepared up front: a cold single page pays for engine
	// creation before it can answer, and a second engine prepared at the same
	// time only competes with the first. A second filler starts once the first
	// page is answered, which is what keeps a batch pipelined.
	pool := newEngines(1)
	defer pool.close()
	grown := false
	reader := bufio.NewReader(input)
	writer := bufio.NewWriter(output)
	defer writer.Flush()
	host := askHost(reader, writer)
	for {
		line, err := reader.ReadBytes('\n')
		if len(line) == 0 && err != nil {
			return nil
		}
		var ask nativeRequest
		reply := nativeReply{ID: ask.ID, Status: "declined"}
		if decodeErr := json.Unmarshal(line, &ask); decodeErr != nil {
			reply.Error = "malformed request"
		} else {
			reply.ID = ask.ID
			vm, takeErr := pool.take()
			if takeErr != nil {
				reply.Error = takeErr.Error()
			} else {
				page := native.Page{HTML: ask.HTML, URL: ask.URL, Fields: ask.Fields, Resources: ask.Resources, Fetch: host}
				markup, runErr := native.Document(vm, page)
				vm.Close()
				if runErr == nil {
					answers, extractErr := native.Extract(markup, ask.Fields)
					if extractErr != nil {
						runErr = extractErr
					} else {
						reply.Status = "ok"
						reply.Markup = markup
						reply.Fields = answers
					}
				}
				if runErr != nil {
					reply.Error = runErr.Error()
				}
			}
		}
		if encodeErr := json.NewEncoder(writer).Encode(reply); encodeErr != nil {
			return encodeErr
		}
		if flushErr := writer.Flush(); flushErr != nil {
			return flushErr
		}
		if !grown {
			grown = true
			go pool.fill()
		}
		if err != nil {
			return nil
		}
	}
}

func newEngines(depth int) *engines {
	e := &engines{ready: make(chan *quickjs.VM, depth), stop: make(chan struct{})}
	for range depth {
		go e.fill()
	}
	return e
}

func (e *engines) fill() {
	for {
		vm, err := native.NewEngine()
		if err != nil {
			return
		}
		select {
		case e.ready <- vm:
		case <-e.stop:
			vm.Close()
			return
		}
		select {
		case <-e.stop:
			return
		default:
		}
	}
}

func (e *engines) take() (*quickjs.VM, error) {
	select {
	case vm := <-e.ready:
		return vm, nil
	case <-e.stop:
		return nil, errors.New("worker shutting down")
	}
}

func (e *engines) close() {
	e.once.Do(func() { close(e.stop) })
	for {
		select {
		case vm := <-e.ready:
			vm.Close()
		default:
			return
		}
	}
}
