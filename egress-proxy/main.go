package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"
)

func main() {
	configPath := flag.String("config", "/etc/egress-proxy/config.json", "path to egress-proxy JSON config")
	connectAddr := flag.String("connect-addr", ":3128", "listen address for L7 HTTPS CONNECT proxy")
	injectAddr := flag.String("inject-addr", ":8080", "listen address for secret-injecting reverse proxy and /healthz")
	healthcheck := flag.Bool("healthcheck", false, "probe local /healthz and exit 0 if healthy")
	flag.Parse()

	if *healthcheck {
		os.Exit(runHealthcheck(*injectAddr))
	}

	cfg, err := LoadConfig(*configPath)
	if err != nil {
		log.Fatalf("egress-proxy: fatal config error: %v", err)
	}

	p := NewProxy(cfg, Options{})
	connectSrv := &http.Server{
		Addr:              *connectAddr,
		Handler:           p.ConnectHandler(),
		ReadHeaderTimeout: 10 * time.Second,
	}
	injectSrv := &http.Server{
		Addr:              *injectAddr,
		Handler:           p.InjectHandler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	errCh := make(chan error, 2)
	go func() {
		log.Printf("egress-proxy: CONNECT allowlist listening on %s (%d domains)", *connectAddr, len(cfg.AllowDomains))
		if err := connectSrv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- fmt.Errorf("connect listener: %w", err)
		}
	}()
	go func() {
		log.Printf("egress-proxy: inject reverse proxy listening on %s (%d routes)", *injectAddr, len(cfg.InjectRoutes))
		if err := injectSrv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- fmt.Errorf("inject listener: %w", err)
		}
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	select {
	case err := <-errCh:
		log.Fatalf("egress-proxy: %v", err)
	case sig := <-sigCh:
		log.Printf("egress-proxy: shutting down on %s", sig)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = connectSrv.Shutdown(ctx)
		_ = injectSrv.Shutdown(ctx)
	}
}

func runHealthcheck(injectAddr string) int {
	addr := injectAddr
	if len(addr) > 0 && addr[0] == ':' {
		addr = "127.0.0.1" + addr
	}
	client := &http.Client{Timeout: 2 * time.Second}
	resp, err := client.Get("http://" + addr + "/healthz")
	if err != nil {
		return 1
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return 1
	}
	return 0
}
