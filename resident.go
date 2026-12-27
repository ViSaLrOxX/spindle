package main

import (
	"context"
	"errors"
	"time"
)

var errRendererBusy = errors.New("render worker is busy")

type residentRenderer struct {
	lifetime context.Context
	cancel   context.CancelFunc
	lane     chan struct{}
	worker   *warmWorker
	timeout  time.Duration
	spare    bool
}

func newResidentRenderer(timeout time.Duration, spare bool) (*residentRenderer, error) {
	ctx, cancel := context.WithCancel(context.Background())
	worker, err := startWorker(ctx, timeout, spare)
	if err != nil {
		cancel()
		return nil, err
	}
	return &residentRenderer{lifetime: ctx, cancel: cancel, lane: make(chan struct{}, 1), worker: worker, timeout: timeout, spare: spare}, nil
}

func (r *residentRenderer) close() {
	r.cancel()
	r.lane <- struct{}{}
	defer func() { <-r.lane }()
	r.worker.close()
}

func (r *residentRenderer) extract(ctx context.Context, f *fetcher, target string, rules []rule, ready, readyState string) (map[string]any, error) {
	select {
	case r.lane <- struct{}{}:
		defer func() { <-r.lane }()
	default:
		return nil, errRendererBusy
	}
	if err := r.lifetime.Err(); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stop := context.AfterFunc(r.lifetime, cancel)
	defer stop()
	initial, err := f.get(ctx, target, nil, true)
	if err != nil {
		return nil, err
	}
	if err := initial.isHTML(); err != nil {
		return nil, err
	}
	if r.worker.stopped {
		worker, err := startWorker(r.lifetime, r.timeout, r.spare)
		if err != nil {
			return nil, err
		}
		r.worker = worker
	}
	options := renderOptions{Wait: "load", ReadyAt: ready, ReadyState: readyState, ViewportWidth: 1280, ViewportHeight: 800}
	result, err := captureFields(ctx, initial, f, rules, options, nil, r.worker.capture)
	return result.fields, err
}
