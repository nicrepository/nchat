package httpserver

import (
	"context"
	"net"
	"net/http"
	"strconv"
	"testing"
)

func TestLocalProbes(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	server, err := ListenLocalProbes(port, func(_ context.Context, path string) bool {
		return path == "/healthz"
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.Close() })

	if err := CheckLocalProbe(port, "/healthz"); err != nil {
		t.Fatal(err)
	}
	if err := CheckLocalProbe(port, "/readyz"); err == nil {
		t.Fatal("unready process reported ready")
	}
	if err := CheckLocalProbe(port, "/scan"); err == nil {
		t.Fatal("probe client accepted an application path")
	}
	response, err := http.Get("http://127.0.0.1:" + strconv.Itoa(port) + "/scan")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode != http.StatusNotFound {
		t.Fatalf("application path returned %d", response.StatusCode)
	}
	if _, err := ListenLocalProbes(port, nil); err == nil {
		t.Fatal("probe started over an occupied port")
	}
	if err := server.Close(); err != nil {
		t.Fatal(err)
	}
	if err := CheckLocalProbe(port, "/healthz"); err == nil {
		t.Fatal("stopped process reported healthy")
	}
}

func TestLocalProbePortValidation(t *testing.T) {
	if _, err := ListenLocalProbes(0, nil); err == nil {
		t.Fatal("invalid port accepted by server")
	}
	if err := CheckLocalProbe(65536, "/healthz"); err == nil {
		t.Fatal("invalid port accepted by client")
	}
}
