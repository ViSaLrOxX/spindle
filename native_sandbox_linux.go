//go:build linux

package main

import (
	"os"
	"syscall"
)

// sandboxAttr puts the worker in its own user, network, IPC and UTS namespaces,
// mapped to the calling user, so page scripts cannot reach a socket or a file.
func sandboxAttr() (*syscall.SysProcAttr, error) {
	return &syscall.SysProcAttr{
		Cloneflags:                 syscall.CLONE_NEWUSER | syscall.CLONE_NEWNET | syscall.CLONE_NEWIPC | syscall.CLONE_NEWUTS,
		UidMappings:                []syscall.SysProcIDMap{{ContainerID: os.Getuid(), HostID: os.Getuid(), Size: 1}},
		GidMappings:                []syscall.SysProcIDMap{{ContainerID: os.Getgid(), HostID: os.Getgid(), Size: 1}},
		GidMappingsEnableSetgroups: false,
	}, nil
}
