//go:build !unix

package core

import "os"

// openReleaseBundleFile opens the already-verified regular file.
func openReleaseBundleFile(path string) (*os.File, error) {
	return os.Open(path)
}
