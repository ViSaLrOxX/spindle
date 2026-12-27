package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
	"sync"
	"syscall"
	"time"

	"spindle.local/browser/native"
)

// nativeLane keeps one sandboxed worker process alive and sends it one page at
// a time. The worker holds prepared engines, so a page pays for its own work
// rather than for engine setup. A page it cannot answer comes back as ok=false
// and the caller uses the browser instead.
type nativeLane struct {
	binary  string
	timeout time.Duration

	resolve func(string) (native.Resource, bool)
	reason  string

	mu      sync.Mutex
	cmd     *exec.Cmd
	input   io.WriteCloser
	output  *bufio.Reader
	pipe    *os.File
	running bool
}

func newNativeLane(timeout time.Duration) (*nativeLane, error) {
	binary := os.Getenv("SPINDLE_NATIVE_BINARY")
	if binary == "" {
		self, err := os.Executable()
		if err != nil {
			return nil, err
		}
		binary = self
	}
	return &nativeLane{binary: binary, timeout: timeout}, nil
}

var (
	sharedOnce sync.Once
	sharedLane *nativeLane
	sharedErr  error
)

// lane returns the process-wide lane, so a long-running server reuses one
// worker instead of starting one per page.
func lane(timeout time.Duration) (*nativeLane, error) {
	sharedOnce.Do(func() { sharedLane, sharedErr = newNativeLane(timeout) })
	return sharedLane, sharedErr
}

func (l *nativeLane) start() error {
	cmd := exec.Command(l.binary, "--native-worker")
	cmd.Env = []string{"SPINDLE_NATIVE_SANDBOX=1", "SPINDLE_HOST_LOCALE=" + hostLocale()}
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Cloneflags:                 syscall.CLONE_NEWUSER | syscall.CLONE_NEWNET | syscall.CLONE_NEWIPC | syscall.CLONE_NEWUTS,
		UidMappings:                []syscall.SysProcIDMap{{ContainerID: os.Getuid(), HostID: os.Getuid(), Size: 1}},
		GidMappings:                []syscall.SysProcIDMap{{ContainerID: os.Getgid(), HostID: os.Getgid(), Size: 1}},
		GidMappingsEnableSetgroups: false,
	}
	cmd.WaitDelay = 200 * time.Millisecond
	input, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	output, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("native worker: %w", err)
	}
	l.cmd, l.input, l.output, l.running = cmd, input, bufio.NewReader(output), true
	l.pipe, _ = output.(*os.File)
	return nil
}

func (l *nativeLane) stop() {
	if l.cmd != nil && l.cmd.Process != nil {
		_ = l.cmd.Process.Kill()
		_, _ = l.cmd.Process.Wait()
	}
	l.cmd, l.input, l.output, l.pipe, l.running = nil, nil, nil, nil, false
}

// warm starts the worker before a page is ready, so engine setup overlaps with
// the document fetch instead of following it.
func (l *nativeLane) warm() {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.running {
		_ = l.start()
	}
}

// close ends the worker; the lane starts a new one if it is used again.
func (l *nativeLane) close() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.stop()
}

// extract answers the requested fields, or reports that this lane cannot.
func (l *nativeLane) extract(ctx context.Context, page native.Page) (string, bool, error) {
	if len(page.Fields) == 0 {
		return "", false, errors.New("no fields requested")
	}
	job := strconv.FormatInt(time.Now().UnixNano(), 36)
	request, err := json.Marshal(nativeRequest{ID: job, HTML: page.HTML, URL: page.URL, Fields: page.Fields, Resources: page.Resources})
	if err != nil {
		return "", false, err
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.resolve = page.Fetch
	if !l.running {
		if err := l.start(); err != nil {
			return "", false, err
		}
	}
	deadline := time.Now().Add(l.timeout)
	if _, err := l.input.Write(append(request, '\n')); err != nil {
		l.stop()
		return "", false, nil
	}
	held := context.AfterFunc(ctx, func() {
		if l.pipe != nil {
			_ = l.pipe.SetReadDeadline(time.Now())
		}
	})
	line, err := l.answer(deadline)
	held()
	if err != nil {
		l.stop()
		return "", false, nil
	}
	var reply nativeReply
	if err := json.Unmarshal(line, &reply); err != nil {
		l.stop()
		return "", false, nil
	}
	if reply.ID != job {
		l.stop()
		return "", false, fmt.Errorf("native worker replied to another job")
	}
	if reply.Status != "ok" {
		l.reason = reply.Error
		return "", false, nil
	}
	return reply.Markup, true, nil
}

// answer reads lines until the worker sends a reply, serving any file it asks
// for through the host's fetcher.
func (l *nativeLane) answer(deadline time.Time) ([]byte, error) {
	for range 64 {
		if l.pipe != nil {
			_ = l.pipe.SetReadDeadline(deadline)
		}
		line, err := l.output.ReadBytes('\n')
		if l.pipe != nil {
			_ = l.pipe.SetReadDeadline(time.Time{})
		}
		if err != nil && len(line) == 0 {
			return nil, err
		}
		var probe struct {
			Need   string `json:"need"`
			Status string `json:"status"`
		}
		if json.Unmarshal(line, &probe) != nil {
			return nil, errors.New("unreadable worker message")
		}
		if probe.Need == "" {
			return line, nil
		}
		answer := struct {
			Body *string `json:"body"`
			Type *string `json:"type"`
		}{}
		if l.resolve != nil {
			if held, ok := l.resolve(probe.Need); ok {
				answer.Body = &held.Body
				answer.Type = &held.Type
			}
		}
		payload, err := json.Marshal(answer)
		if err != nil {
			return nil, err
		}
		if _, err := l.input.Write(append(payload, '\n')); err != nil {
			return nil, err
		}
	}
	return nil, errors.New("worker asked for too many files")
}

// workerMode is the entry point the sandboxed child uses.
func workerMode() error {
	if os.Getenv("SPINDLE_NATIVE_SANDBOX") != "1" {
		return fmt.Errorf("native worker refuses to run outside its sandbox")
	}
	return nativeWorker(os.Stdin, os.Stdout)
}

func hostLocale() string {
	for _, name := range []string{"LC_ALL", "LC_TIME", "LANG"} {
		if value := os.Getenv(name); value != "" {
			return value
		}
	}
	return "C"
}
