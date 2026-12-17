package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestParseConfig(t *testing.T) {
	valid := []byte(`{
		"allowDomains": ["github.com", "api.cloudflare.com"],
		"injectRoutes": [
			{
				"id": "github",
				"upstream": "https://github.com",
				"allowedPathRegex": "^/ValeriD/my-repo(\\.git)?/(info/refs|git-upload-pack|git-receive-pack)$",
				"auth": { "type": "basic", "username": "x-access-token", "passwordEnv": "DEV_SETUP_GITHUB_PAT" }
			},
			{
				"id": "cloudflare",
				"upstream": "https://api.cloudflare.com",
				"auth": { "type": "bearer", "tokenEnv": "CLOUDFLARE_API_TOKEN" }
			},
			{
				"id": "custom",
				"upstream": "https://api.example.com",
				"auth": { "type": "header", "header": "X-API-Key", "tokenEnv": "CUSTOM_API_KEY" }
			}
		]
	}`)

	cfg, err := ParseConfig(valid)
	if err != nil {
		t.Fatalf("expected valid config, got error: %v", err)
	}
	if len(cfg.AllowDomains) != 2 || len(cfg.InjectRoutes) != 3 {
		t.Fatalf("unexpected counts: domains=%d routes=%d", len(cfg.AllowDomains), len(cfg.InjectRoutes))
	}

	invalidCases := []struct {
		name string
		raw  string
	}{
		{"malformed JSON", `{`},
		{"trailing garbage JSON", `{"allowDomains": []} garbage`},
		{"raw IP in allowDomains", `{"allowDomains": ["1.1.1.1"]}`},
		{"uppercase or wildcard domain", `{"allowDomains": ["*.github.com"]}`},
		{"plain http upstream", `{"allowDomains": [], "injectRoutes": [{"id": "x", "upstream": "http://example.com", "auth": {"type": "bearer", "tokenEnv": "TOK"}}]}`},
		{"upstream with path", `{"allowDomains": [], "injectRoutes": [{"id": "x", "upstream": "https://example.com/v1", "auth": {"type": "bearer", "tokenEnv": "TOK"}}]}`},
		{"reserved healthz route id", `{"allowDomains": [], "injectRoutes": [{"id": "healthz", "upstream": "https://example.com", "auth": {"type": "bearer", "tokenEnv": "TOK"}}]}`},
		{"reserved status route id", `{"allowDomains": [], "injectRoutes": [{"id": "status", "upstream": "https://example.com", "auth": {"type": "bearer", "tokenEnv": "TOK"}}]}`},
		{"invalid regex", `{"allowDomains": [], "injectRoutes": [{"id": "x", "upstream": "https://example.com", "allowedPathRegex": "[invalid", "auth": {"type": "bearer", "tokenEnv": "TOK"}}]}`},
		{"duplicate route id", `{"allowDomains": [], "injectRoutes": [{"id": "a", "upstream": "https://a.example", "auth": {"type": "bearer", "tokenEnv": "T1"}}, {"id": "a", "upstream": "https://b.example", "auth": {"type": "bearer", "tokenEnv": "T2"}}]}`},
		{"unknown auth type", `{"allowDomains": [], "injectRoutes": [{"id": "a", "upstream": "https://a.example", "auth": {"type": "magic"}}]}`},
		{"missing bearer tokenEnv", `{"allowDomains": [], "injectRoutes": [{"id": "a", "upstream": "https://a.example", "auth": {"type": "bearer"}}]}`},
		{"missing basic username", `{"allowDomains": [], "injectRoutes": [{"id": "a", "upstream": "https://a.example", "auth": {"type": "basic", "passwordEnv": "PAT"}}]}`},
		{"missing header name", `{"allowDomains": [], "injectRoutes": [{"id": "a", "upstream": "https://a.example", "auth": {"type": "header", "tokenEnv": "TOK"}}]}`},
		{"missing header tokenEnv", `{"allowDomains": [], "injectRoutes": [{"id": "a", "upstream": "https://a.example", "auth": {"type": "header", "header": "X-API-Key"}}]}`},
		{"invalid header token", `{"allowDomains": [], "injectRoutes": [{"id": "a", "upstream": "https://a.example", "auth": {"type": "header", "header": "Bad Header", "tokenEnv": "TOK"}}]}`},
		{"forbidden Host header", `{"allowDomains": [], "injectRoutes": [{"id": "a", "upstream": "https://a.example", "auth": {"type": "header", "header": "host", "tokenEnv": "TOK"}}]}`},
		{"forbidden Content-Length header", `{"allowDomains": [], "injectRoutes": [{"id": "a", "upstream": "https://a.example", "auth": {"type": "header", "header": "Content-Length", "tokenEnv": "TOK"}}]}`},
		{"forbidden Transfer-Encoding header", `{"allowDomains": [], "injectRoutes": [{"id": "a", "upstream": "https://a.example", "auth": {"type": "header", "header": "transfer-encoding", "tokenEnv": "TOK"}}]}`},
		{"forbidden Connection header", `{"allowDomains": [], "injectRoutes": [{"id": "a", "upstream": "https://a.example", "auth": {"type": "header", "header": "Connection", "tokenEnv": "TOK"}}]}`},
		{"invalid route id", `{"allowDomains": [], "injectRoutes": [{"id": "bad/id", "upstream": "https://a.example", "auth": {"type": "bearer", "tokenEnv": "T"}}]}`},
	}
	for _, tc := range invalidCases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := ParseConfig([]byte(tc.raw)); err == nil {
				t.Fatalf("expected error for %s, got nil", tc.name)
			}
		})
	}
}

func TestConnectProxy(t *testing.T) {
	cfg, err := ParseConfig([]byte(`{"allowDomains": ["github.com"]}`))
	if err != nil {
		t.Fatal(err)
	}

	var upstreamHits atomic.Int32
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("hello-from-upstream"))
	}))
	defer upstream.Close()
	upstreamAddr := strings.TrimPrefix(upstream.URL, "https://")

	p := NewProxy(cfg, Options{
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "tcp", upstreamAddr)
		},
	})
	proxySrv := httptest.NewServer(p.ConnectHandler())
	defer proxySrv.Close()
	proxyAddr := strings.TrimPrefix(proxySrv.URL, "http://")

	t.Run("rejects plain HTTP request", func(t *testing.T) {
		resp, err := http.Get(proxySrv.URL + "/anything")
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusMethodNotAllowed {
			t.Fatalf("expected 405, got %d", resp.StatusCode)
		}
	})

	rejectConnect := []struct {
		name   string
		target string
	}{
		{"port 80 blocked", "github.com:80"},
		{"raw IPv4 blocked", "1.1.1.1:443"},
		{"raw IPv6 blocked", "[2606:4700:4700::1111]:443"},
		{"non-allowlisted domain blocked", "evil.example:443"},
	}
	for _, tc := range rejectConnect {
		t.Run(tc.name, func(t *testing.T) {
			conn, err := net.Dial("tcp", proxyAddr)
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			fmt.Fprintf(conn, "CONNECT %s HTTP/1.1\r\nHost: %s\r\n\r\n", tc.target, tc.target)
			resp, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: http.MethodConnect})
			if err != nil {
				t.Fatal(err)
			}
			if resp.StatusCode != http.StatusForbidden {
				t.Fatalf("expected 403 for %s, got %d", tc.target, resp.StatusCode)
			}
		})
	}

	dialTunnel := func(t *testing.T, target string) net.Conn {
		t.Helper()
		conn, err := net.Dial("tcp", proxyAddr)
		if err != nil {
			t.Fatal(err)
		}
		fmt.Fprintf(conn, "CONNECT %s HTTP/1.1\r\nHost: %s\r\n\r\n", target, target)
		resp, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: http.MethodConnect})
		if err != nil {
			conn.Close()
			t.Fatal(err)
		}
		if resp.StatusCode != http.StatusOK {
			conn.Close()
			t.Fatalf("expected 200 CONNECT for %s, got %d", target, resp.StatusCode)
		}
		return conn
	}

	t.Run("allows exact domain and subdomain with matching TLS SNI", func(t *testing.T) {
		for _, host := range []string{"github.com", "api.github.com"} {
			conn := dialTunnel(t, host+":443")
			tlsConn := tls.Client(conn, &tls.Config{ServerName: host, InsecureSkipVerify: true})
			if err := tlsConn.Handshake(); err != nil {
				conn.Close()
				t.Fatalf("expected TLS handshake to succeed for %s, got: %v", host, err)
			}
			fmt.Fprintf(tlsConn, "GET / HTTP/1.1\r\nHost: %s\r\nConnection: close\r\n\r\n", host)
			resp, err := http.ReadResponse(bufio.NewReader(tlsConn), nil)
			if err != nil {
				conn.Close()
				t.Fatalf("failed reading upstream response for %s: %v", host, err)
			}
			body, _ := io.ReadAll(resp.Body)
			conn.Close()
			if resp.StatusCode != http.StatusOK || string(body) != "hello-from-upstream" {
				t.Fatalf("unexpected response for %s: %d %q", host, resp.StatusCode, string(body))
			}
		}
	})

	t.Run("rejects TLS ClientHello omitting SNI", func(t *testing.T) {
		before := upstreamHits.Load()
		conn := dialTunnel(t, "api.github.com:443")
		defer conn.Close()
		tlsConn := tls.Client(conn, &tls.Config{ServerName: "", InsecureSkipVerify: true})
		if err := tlsConn.Handshake(); err == nil {
			t.Fatalf("expected TLS handshake to fail when SNI is omitted")
		}
		if upstreamHits.Load() != before {
			t.Fatalf("upstream should not be hit when SNI is omitted")
		}
	})

	t.Run("rejects mismatched TLS SNI (shared CDN bypass)", func(t *testing.T) {
		before := upstreamHits.Load()
		conn := dialTunnel(t, "api.github.com:443")
		defer conn.Close()
		tlsConn := tls.Client(conn, &tls.Config{ServerName: "evil.example", InsecureSkipVerify: true})
		if err := tlsConn.Handshake(); err == nil {
			t.Fatalf("expected TLS handshake to fail on SNI mismatch")
		}
		if upstreamHits.Load() != before {
			t.Fatalf("upstream should not be hit on SNI mismatch")
		}
	})

	t.Run("rejects non-TLS plaintext over CONNECT", func(t *testing.T) {
		conn := dialTunnel(t, "api.github.com:443")
		defer conn.Close()
		_, _ = conn.Write([]byte("GET / HTTP/1.1\r\nHost: api.github.com\r\n\r\n"))
		buf := make([]byte, 16)
		if n, err := conn.Read(buf); err == nil && n > 0 {
			t.Fatalf("expected connection to be closed for non-TLS traffic, got %q", string(buf[:n]))
		}
	})
}

func TestInjectProxy(t *testing.T) {
	var lastAuth, lastAPIKey, lastPath, lastQuery string
	var hits atomic.Int32
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		lastAuth = r.Header.Get("Authorization")
		lastAPIKey = r.Header.Get("X-API-Key")
		lastPath = r.URL.Path
		lastQuery = r.URL.RawQuery
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	}))
	defer upstream.Close()

	cfgJSON := fmt.Sprintf(`{
		"allowDomains": [],
		"injectRoutes": [
			{
				"id": "github",
				"upstream": %q,
				"allowedPathRegex": "^/ValeriD/my-repo(\\.git)?/(info/refs|git-upload-pack|git-receive-pack)$",
				"auth": { "type": "basic", "username": "x-access-token", "passwordEnv": "DEV_SETUP_GITHUB_PAT" }
			},
			{
				"id": "cloudflare",
				"upstream": %q,
				"auth": { "type": "bearer", "tokenEnv": "CLOUDFLARE_API_TOKEN" }
			},
			{
				"id": "custom",
				"upstream": %q,
				"auth": { "type": "header", "header": "x-api-key", "tokenEnv": "CUSTOM_API_KEY" }
			},
			{
				"id": "unset",
				"upstream": %q,
				"auth": { "type": "bearer", "tokenEnv": "MISSING_SECRET" }
			}
		]
	}`, upstream.URL, upstream.URL, upstream.URL, upstream.URL)

	cfg, err := ParseConfig([]byte(cfgJSON))
	if err != nil {
		t.Fatal(err)
	}

	secrets := map[string]string{
		"DEV_SETUP_GITHUB_PAT": "real-pat-123",
		"CLOUDFLARE_API_TOKEN": "real-cf-token",
		"CUSTOM_API_KEY":       "real-api-key-456",
	}
	p := NewProxy(cfg, Options{
		Transport: upstream.Client().Transport,
		LookupEnv: func(k string) (string, bool) {
			v, ok := secrets[k]
			return v, ok
		},
	})
	srv := httptest.NewServer(p.InjectHandler())
	defer srv.Close()

	t.Run("healthz returns 200", func(t *testing.T) {
		resp, err := http.Get(srv.URL + "/healthz")
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("expected 200, got %d", resp.StatusCode)
		}
	})

	t.Run("unknown route returns 404", func(t *testing.T) {
		resp, err := http.Get(srv.URL + "/nope/path")
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("expected 404, got %d", resp.StatusCode)
		}
	})

	t.Run("github route injects real basic PAT for allowed repo path", func(t *testing.T) {
		req, _ := http.NewRequest(http.MethodGet, srv.URL+"/github/ValeriD/my-repo.git/info/refs?service=git-upload-pack", nil)
		req.Header.Set("Authorization", "Basic ZHVtbXk6ZHVtbXk=")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("expected 200, got %d", resp.StatusCode)
		}
		wantAuth := "Basic eC1hY2Nlc3MtdG9rZW46cmVhbC1wYXQtMTIz"
		if lastAuth != wantAuth {
			t.Fatalf("expected injected auth %q, got %q", wantAuth, lastAuth)
		}
		if lastPath != "/ValeriD/my-repo.git/info/refs" || lastQuery != "service=git-upload-pack" {
			t.Fatalf("unexpected upstream path/query: %q ? %q", lastPath, lastQuery)
		}
	})

	t.Run("github route blocks gists, foreign repos, and path traversal", func(t *testing.T) {
		blocked := []string{
			"/github/gists",
			"/github/ValeriD/other-repo.git/info/refs",
			"/github/ValeriD/my-repo.git/../other-repo.git/info/refs",
		}
		for _, pth := range blocked {
			before := hits.Load()
			resp, err := http.Get(srv.URL + pth)
			if err != nil {
				t.Fatal(err)
			}
			resp.Body.Close()
			if resp.StatusCode != http.StatusForbidden {
				t.Fatalf("expected 403 for %s, got %d", pth, resp.StatusCode)
			}
			if hits.Load() != before {
				t.Fatalf("upstream should not be called for blocked path %s", pth)
			}
		}
	})

	t.Run("cloudflare route strips dummy bearer and injects real token", func(t *testing.T) {
		req, _ := http.NewRequest(http.MethodGet, srv.URL+"/cloudflare/client/v4/accounts", nil)
		req.Header.Set("Authorization", "Bearer proxy-managed")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("expected 200, got %d", resp.StatusCode)
		}
		if lastAuth != "Bearer real-cf-token" || lastPath != "/client/v4/accounts" {
			t.Fatalf("unexpected upstream auth/path: %q %q", lastAuth, lastPath)
		}
	})

	t.Run("custom header route strips incoming Authorization and target header then injects real secret", func(t *testing.T) {
		req, _ := http.NewRequest(http.MethodGet, srv.URL+"/custom/v1/items", nil)
		req.Header.Set("Authorization", "Bearer spoofed")
		req.Header.Set("X-API-Key", "proxy-managed")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("expected 200, got %d", resp.StatusCode)
		}
		if lastAPIKey != "real-api-key-456" {
			t.Fatalf("expected injected X-API-Key %q, got %q", "real-api-key-456", lastAPIKey)
		}
		if lastAuth != "" {
			t.Fatalf("expected Authorization to be stripped on header auth route, got %q", lastAuth)
		}
		if lastPath != "/v1/items" {
			t.Fatalf("expected upstream path /v1/items, got %q", lastPath)
		}
	})

	t.Run("unset secret fails closed with 503", func(t *testing.T) {
		before := hits.Load()
		resp, err := http.Get(srv.URL + "/unset/anything")
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("expected 503 when secret env is unset, got %d", resp.StatusCode)
		}
		if hits.Load() != before {
			t.Fatalf("upstream should not be called when secret is unset")
		}
	})
}

func TestStatusEndpoint(t *testing.T) {
	cfg, err := ParseConfig([]byte(`{
		"allowDomains": [],
		"injectRoutes": [
			{"id": "gh", "upstream": "https://github.com", "auth": {"type": "basic", "username": "x-access-token", "passwordEnv": "DEV_SETUP_GITHUB_PAT"}},
			{"id": "cf1", "upstream": "https://api.cloudflare.com", "auth": {"type": "bearer", "tokenEnv": "CLOUDFLARE_API_TOKEN"}},
			{"id": "cf2", "upstream": "https://api.cloudflare.com", "auth": {"type": "bearer", "tokenEnv": "CLOUDFLARE_API_TOKEN"}},
			{"id": "custom", "upstream": "https://api.example.com", "auth": {"type": "header", "header": "X-API-Key", "tokenEnv": "CUSTOM_API_KEY"}}
		]
	}`))
	if err != nil {
		t.Fatal(err)
	}

	t.Run("reports sorted deduplicated missing secret names without leaking any secret values", func(t *testing.T) {
		env := map[string]string{
			"DEV_SETUP_GITHUB_PAT": "super-secret-pat-value",
			"CUSTOM_API_KEY":       "",
		}
		p := NewProxy(cfg, Options{
			LookupEnv: func(k string) (string, bool) {
				v, ok := env[k]
				return v, ok
			},
		})
		srv := httptest.NewServer(p.InjectHandler())
		defer srv.Close()

		resp, err := http.Get(srv.URL + "/status")
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(resp.Body)

		if resp.StatusCode != http.StatusOK {
			t.Fatalf("expected 200, got %d (%s)", resp.StatusCode, string(body))
		}
		if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
			t.Fatalf("expected application/json Content-Type, got %q", ct)
		}
		if strings.Contains(string(body), "super-secret-pat-value") {
			t.Fatalf("status response leaked secret value: %s", string(body))
		}

		var payload struct {
			MissingSecrets []string `json:"missingSecrets"`
		}
		if err := json.Unmarshal(body, &payload); err != nil {
			t.Fatalf("invalid JSON %q: %v", string(body), err)
		}
		want := []string{"CLOUDFLARE_API_TOKEN", "CUSTOM_API_KEY"}
		if len(payload.MissingSecrets) != len(want) || payload.MissingSecrets[0] != want[0] || payload.MissingSecrets[1] != want[1] {
			t.Fatalf("expected missingSecrets=%v, got %v", want, payload.MissingSecrets)
		}
	})

	t.Run("returns empty JSON array when all secrets are set", func(t *testing.T) {
		env := map[string]string{
			"DEV_SETUP_GITHUB_PAT": "pat-val",
			"CLOUDFLARE_API_TOKEN": "cf-val",
			"CUSTOM_API_KEY":       "key-val",
		}
		p := NewProxy(cfg, Options{
			LookupEnv: func(k string) (string, bool) {
				v, ok := env[k]
				return v, ok
			},
		})
		srv := httptest.NewServer(p.InjectHandler())
		defer srv.Close()

		resp, err := http.Get(srv.URL + "/status")
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(resp.Body)

		if resp.StatusCode != http.StatusOK {
			t.Fatalf("expected 200, got %d", resp.StatusCode)
		}
		var payload struct {
			MissingSecrets []string `json:"missingSecrets"`
		}
		if err := json.Unmarshal(body, &payload); err != nil {
			t.Fatalf("invalid JSON %q: %v", string(body), err)
		}
		if payload.MissingSecrets == nil || len(payload.MissingSecrets) != 0 {
			t.Fatalf("expected non-nil empty missingSecrets array, got %#v (%s)", payload.MissingSecrets, string(body))
		}
	})
}
