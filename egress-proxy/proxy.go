package main

import (
	"context"
	"encoding/base64"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"os"
	"path"
	"strings"
	"sync"
	"time"
)

// Options lets tests inject dialer, transport, and environment lookup seams.
type Options struct {
	DialContext func(ctx context.Context, network, addr string) (net.Conn, error)
	Transport   http.RoundTripper
	LookupEnv   func(key string) (string, bool)
}

// Proxy serves both the L7 SNI-verified CONNECT proxy and the secret-injecting reverse proxy.
type Proxy struct {
	cfg       *Config
	dial      func(ctx context.Context, network, addr string) (net.Conn, error)
	transport http.RoundTripper
	lookupEnv func(key string) (string, bool)
	routes    map[string]*InjectRoute
}

// NewProxy builds a Proxy from a validated Config and optional test seams.
func NewProxy(cfg *Config, opts Options) *Proxy {
	dial := opts.DialContext
	if dial == nil {
		d := &net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}
		dial = d.DialContext
	}
	tr := opts.Transport
	if tr == nil {
		tr = http.DefaultTransport
	}
	lookup := opts.LookupEnv
	if lookup == nil {
		lookup = os.LookupEnv
	}
	routes := make(map[string]*InjectRoute, len(cfg.InjectRoutes))
	for i := range cfg.InjectRoutes {
		r := &cfg.InjectRoutes[i]
		routes[r.ID] = r
	}
	return &Proxy{
		cfg:       cfg,
		dial:      dial,
		transport: tr,
		lookupEnv: lookup,
		routes:    routes,
	}
}

// ConnectHandler serves the L7 HTTPS CONNECT proxy (:3128).
// Only port 443 to allowlisted hostnames with matching TLS ClientHello SNI is permitted.
func (p *Proxy) ConnectHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodConnect {
			http.Error(w, "only HTTPS CONNECT is allowed", http.StatusMethodNotAllowed)
			return
		}
		host, port, err := net.SplitHostPort(r.Host)
		if err != nil || port != "443" {
			http.Error(w, "only port 443 is allowed", http.StatusForbidden)
			return
		}
		host = strings.ToLower(strings.TrimSuffix(host, "."))
		if !p.cfg.AllowsDomain(host) {
			http.Error(w, "domain not allowlisted", http.StatusForbidden)
			return
		}

		hj, ok := w.(http.Hijacker)
		if !ok {
			http.Error(w, "hijacking not supported", http.StatusInternalServerError)
			return
		}
		clientConn, bufRW, err := hj.Hijack()
		if err != nil {
			return
		}
		defer clientConn.Close()

		// Confirm tunnel established so client begins TLS ClientHello; inspect SNI BEFORE dialling upstream.
		if _, err := clientConn.Write([]byte("HTTP/1.1 200 Connection Established\r\n\r\n")); err != nil {
			return
		}
		_ = clientConn.SetReadDeadline(time.Now().Add(5 * time.Second))
		sni, helloBytes, err := PeekClientHelloSNI(bufRW)
		_ = clientConn.SetReadDeadline(time.Time{})
		if err != nil || sni != host {
			return
		}

		ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
		upstreamConn, err := p.dial(ctx, "tcp", net.JoinHostPort(host, "443"))
		cancel()
		if err != nil {
			return
		}
		defer upstreamConn.Close()

		if _, err := upstreamConn.Write(helloBytes); err != nil {
			return
		}

		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			_, _ = io.Copy(upstreamConn, bufRW)
			if tc, ok := upstreamConn.(interface{ CloseWrite() error }); ok {
				_ = tc.CloseWrite()
			}
		}()
		go func() {
			defer wg.Done()
			_, _ = io.Copy(clientConn, upstreamConn)
			if tc, ok := clientConn.(interface{ CloseWrite() error }); ok {
				_ = tc.CloseWrite()
			}
		}()
		wg.Wait()
	})
}

// InjectHandler serves the secret-injecting reverse proxy (:8080) and /healthz.
// Requests to /<route-id>/<path> have incoming Authorization stripped, path validated
// against allowedPathRegex (if configured), and real credentials injected from env.
func (p *Proxy) InjectHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("ok\n"))
			return
		}

		trimmed := strings.TrimPrefix(r.URL.Path, "/")
		routeID, rest, hasSlash := strings.Cut(trimmed, "/")
		route, ok := p.routes[routeID]
		if !ok || routeID == "" {
			http.Error(w, "unknown route", http.StatusNotFound)
			return
		}

		// Normalize path before regex check so /repo/../other cannot bypass allowedPathRegex.
		targetPath := "/"
		if hasSlash {
			targetPath = path.Clean("/" + rest)
			if strings.HasSuffix(rest, "/") && targetPath != "/" {
				targetPath += "/"
			}
		}
		if route.pathPattern != nil && !route.pathPattern.MatchString(targetPath) {
			http.Error(w, "path not allowed for route", http.StatusForbidden)
			return
		}

		authHeader, ok := p.buildAuthHeader(route.Auth)
		if !ok {
			http.Error(w, "route secret is not configured", http.StatusServiceUnavailable)
			return
		}

		rp := &httputil.ReverseProxy{
			Transport: p.transport,
			Rewrite: func(pr *httputil.ProxyRequest) {
				pr.SetURL(route.upstreamURL)
				pr.Out.URL.Path = targetPath
				pr.Out.URL.RawPath = ""
				pr.Out.Host = route.upstreamURL.Host
				pr.Out.Header.Del("Authorization")
				pr.Out.Header.Set("Authorization", authHeader)
			},
		}
		rp.ServeHTTP(w, r)
	})
}

func (p *Proxy) buildAuthHeader(a AuthConfig) (string, bool) {
	switch a.Type {
	case "bearer":
		tok, ok := p.lookupEnv(a.TokenEnv)
		if !ok || tok == "" {
			return "", false
		}
		return "Bearer " + tok, true
	case "basic":
		pass, ok := p.lookupEnv(a.PasswordEnv)
		if !ok || pass == "" {
			return "", false
		}
		return "Basic " + base64.StdEncoding.EncodeToString([]byte(a.Username+":"+pass)), true
	default:
		return "", false
	}
}
