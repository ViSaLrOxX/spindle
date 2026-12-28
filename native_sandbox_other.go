//go:build !linux

package main

import (
	"errors"
	"syscall"
)

// sandboxAttr refuses to start the worker: the isolation the lane relies on is
// built from Linux namespaces, and a worker without them could reach the
// network and the filesystem from page script. Those builds answer with
// Chromium instead.
func sandboxAttr() (*syscall.SysProcAttr, error) {
	return nil, errors.New("the embedded lane needs Linux namespaces")
}
