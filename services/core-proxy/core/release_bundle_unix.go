//go:build unix

package core

import (
	"os"
	"syscall"
)

// openReleaseBundleFile opens without blocking so a FIFO or device cannot hold
// a handler goroutine even if it replaces the path after the regular-file
// check.
func openReleaseBundleFile(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
}
