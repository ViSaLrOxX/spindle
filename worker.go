package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

type workerReply struct {
	Result   *browserEnvelope `json:"result,omitempty"`
	Error    string           `json:"error,omitempty"`
	TimedOut bool             `json:"timed_out,omitempty"`
}

type warmWorker struct {
	command   *exec.Cmd
	input     io.WriteCloser
	output    *bufio.Scanner
	pipe      io.ReadCloser
	stopped   bool
	stderr    *bufferLimit
	terminate func() error
}

func startWorker(ctx context.Context, warmup time.Duration, primePage bool, cachePaths ...string) (*warmWorker, error) {
	script, err := renderScript()
	if err != nil {
		return nil, err
	}
	args := []string{script, "--worker"}
	if warmup > 0 {
		args = append(args, "--warmup", strconv.FormatInt(max(1, warmup.Milliseconds()), 10))
	}
	if primePage {
		args = append(args, "--park-blank-page")
	}
	command := exec.CommandContext(ctx, "node", args...)
	command.Env = rendererEnvironment()
	if len(cachePaths) > 0 && cachePaths[0] != "" {
		command.Env = append(command.Env, "NODE_COMPILE_CACHE="+cachePaths[0])
	}
	stderr := &bufferLimit{limit: 16 << 10}
	command.Stderr = stderr
	command.WaitDelay = 4 * time.Second
	terminate := sync.OnceValue(func() error { return command.Process.Signal(syscall.SIGTERM) })
	command.Cancel = terminate
	input, err := command.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := command.StdoutPipe()
	if err != nil {
		_ = input.Close()
		return nil, err
	}
	if err := command.Start(); err != nil {
		_ = input.Close()
		_ = stdout.Close()
		return nil, err
	}
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 32<<10), browserLimit*6+8192)
	return &warmWorker{command: command, input: input, output: scanner, pipe: stdout, stderr: stderr, terminate: terminate}, nil
}

func (w *warmWorker) close() {
	if w.stopped {
		return
	}
	w.stopped = true
	_ = w.input.Close()
	done := make(chan error, 1)
	go func() { done <- w.command.Wait() }()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		_ = w.command.Process.Kill()
		<-done
	}
}

func (w *warmWorker) capture(ctx context.Context, options renderOptions) (browserEnvelope, error) {
	if w.stopped {
		return browserEnvelope{}, errors.New("browser worker is stopped")
	}
	data, err := json.Marshal(options)
	if err != nil {
		return browserEnvelope{}, err
	}
	type packet struct {
		value workerReply
		err   error
	}
	done := make(chan packet, 1)
	go func() {
		if _, err := w.input.Write(append(data, '\n')); err != nil {
			done <- packet{err: err}
			return
		}
		if !w.output.Scan() {
			err := w.output.Err()
			if err == nil {
				err = io.ErrUnexpectedEOF
			}
			done <- packet{err: err}
			return
		}
		var reply workerReply
		err := readJSON(bytes.NewReader(w.output.Bytes()), &reply)
		done <- packet{value: reply, err: err}
	}()
	select {
	case response := <-done:
		if response.err != nil {
			w.close()
			if detail := strings.TrimSpace(w.stderr.buffer.String()); detail != "" {
				return browserEnvelope{}, fmt.Errorf("browser worker ended: %w: %s", response.err, detail)
			}
			return browserEnvelope{}, fmt.Errorf("browser worker ended: %w", response.err)
		}
		if response.value.TimedOut {
			return browserEnvelope{}, context.DeadlineExceeded
		}
		if response.value.Error != "" {
			return browserEnvelope{}, fmt.Errorf("renderer failed: %s", strings.TrimSpace(response.value.Error))
		}
		if response.value.Result == nil {
			w.close()
			return browserEnvelope{}, errors.New("invalid browser worker response")
		}
		return *response.value.Result, nil
	case <-ctx.Done():
		_ = w.terminate()
		_ = w.pipe.Close()
		w.close()
		select {
		case <-done:
		case <-time.After(100 * time.Millisecond):
		}
		return browserEnvelope{}, ctx.Err()
	}
}
