package httpserver

import (
	"context"
	"errors"
	"net"
	"net/http"
	"strconv"
	"time"
)

const localProbeTimeout = time.Second

// ListenLocalProbes serves only health checks. The Pod service never publishes
// this listener, and the handler has no access to an application request body.
func ListenLocalProbes(port int, check func(context.Context, string) bool) (*http.Server, error) {
	address, err := probeAddress(port)
	if err != nil {
		return nil, err
	}
	listener, err := net.Listen("tcp", address)
	if err != nil {
		return nil, err
	}
	mux := http.NewServeMux()
	for _, path := range []string{"/healthz", "/readyz"} {
		mux.HandleFunc("GET "+path, func(w http.ResponseWriter, r *http.Request) {
			ctx, cancel := context.WithTimeout(r.Context(), localProbeTimeout)
			defer cancel()
			if !check(ctx, path) {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			w.WriteHeader(http.StatusOK)
		})
	}
	server := &http.Server{Handler: mux, ReadHeaderTimeout: localProbeTimeout, ReadTimeout: localProbeTimeout,
		WriteTimeout: 2 * localProbeTimeout, MaxHeaderBytes: 1024}
	go func() { _ = server.Serve(listener) }()
	return server, nil
}

func probeAddress(port int) (string, error) {
	if port < 1 || port > 65535 {
		return "", errors.New("invalid local probe port")
	}
	return net.JoinHostPort("127.0.0.1", strconv.Itoa(port)), nil
}

func CheckLocalProbe(port int, path string) error {
	address, err := probeAddress(port)
	if err != nil {
		return err
	}
	if path != "/readyz" && path != "/healthz" {
		return errors.New("invalid local probe path")
	}
	transport := &http.Transport{DisableKeepAlives: true}
	client := &http.Client{Transport: transport, Timeout: 2 * localProbeTimeout,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	response, err := client.Get("http://" + address + path)
	if err != nil {
		return err
	}
	_ = response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return errors.New("local probe failed")
	}
	return nil
}
