package main

import (
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"time"
)

// healthcheckRequested reports whether the binary was started with the
// --healthcheck probe flag.
func healthcheckRequested(args []string) bool {
	if len(args) != 1 {
		return false
	}
	return args[0] == "--healthcheck" || args[0] == "-healthcheck"
}

// runHealthcheck probes the local /healthz endpoint and returns the process
// exit code. It reads only COTTAGE_LISTEN: no key, token, or other secret is
// needed to probe liveness.
func runHealthcheck(envName, fallback string) int {
	address := os.Getenv(envName)
	if address == "" {
		address = fallback
	}
	if err := probeHealth(address); err != nil {
		fmt.Fprintf(os.Stderr, "healthcheck failed: %v\n", err)
		return 1
	}
	return 0
}

func probeHealth(address string) error {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return fmt.Errorf("invalid listen address: %w", err)
	}
	probeHost := host
	switch host {
	case "", "0.0.0.0":
		probeHost = "127.0.0.1"
	case "::":
		probeHost = "::1"
	}
	target := "http://" + net.JoinHostPort(probeHost, port) + "/healthz"
	// The local proxy accepts only a loopback Host header. Match the address
	// family so a non-default loopback bind still sends an accepted Host.
	headerHost := net.JoinHostPort(probeHost, port)
	if ip := net.ParseIP(probeHost); ip != nil && ip.IsLoopback() {
		if ip.To4() == nil {
			headerHost = net.JoinHostPort("::1", port)
		} else if !ip.Equal(net.IPv4(127, 0, 0, 1)) {
			headerHost = net.JoinHostPort("127.0.0.1", port)
		}
	}
	client := &http.Client{
		Timeout: 2 * time.Second,
		Transport: &http.Transport{
			Proxy:             nil,
			DisableKeepAlives: true,
		},
	}
	request, err := http.NewRequest(http.MethodGet, target, nil)
	if err != nil {
		return err
	}
	request.Host = headerHost
	response, err := client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	body, err := io.ReadAll(io.LimitReader(response.Body, 4096))
	if err != nil {
		return err
	}
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("status %d from %s", response.StatusCode, target)
	}
	if !strings.Contains(string(body), `"status":"ok"`) {
		return fmt.Errorf("unexpected health body from %s", target)
	}
	return nil
}
