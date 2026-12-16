package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"regexp"
	"strings"
)

var (
	domainRe               = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$`)
	routeIDRe              = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]*$`)
	envNameRe              = regexp.MustCompile(`^[A-Z_][A-Z0-9_]*$`)
	headerTokenRe          = regexp.MustCompile("^[!#$%&'*+\\-.^_`|~0-9A-Za-z]+$")
	forbiddenInjectHeaders = map[string]bool{
		"Host":              true,
		"Content-Length":    true,
		"Transfer-Encoding": true,
		"Connection":        true,
	}
)

// Config is the validated runtime configuration for the Egress Proxy.
type Config struct {
	AllowDomains []string      `json:"allowDomains"`
	InjectRoutes []InjectRoute `json:"injectRoutes"`
}

// InjectRoute maps /<ID>/* on the inject listener to an HTTPS upstream origin with Named Secret injection.
type InjectRoute struct {
	ID               string     `json:"id"`
	Upstream         string     `json:"upstream"`
	AllowedPathRegex string     `json:"allowedPathRegex,omitempty"`
	Auth             AuthConfig `json:"auth"`

	upstreamURL *url.URL
	pathPattern *regexp.Regexp
}

// AuthConfig describes how a Named Secret is injected from the Egress Proxy's environment.
type AuthConfig struct {
	Type        string `json:"type"`
	TokenEnv    string `json:"tokenEnv,omitempty"`
	Username    string `json:"username,omitempty"`
	PasswordEnv string `json:"passwordEnv,omitempty"`
	Header      string `json:"header,omitempty"`
}

// SecretEnv returns the environment variable name holding the secret for this auth config.
func (a AuthConfig) SecretEnv() string {
	switch a.Type {
	case "bearer", "header":
		return a.TokenEnv
	case "basic":
		return a.PasswordEnv
	default:
		return ""
	}
}

// Validate checks that the auth configuration names a valid scheme and env var(s).
func (a AuthConfig) Validate() error {
	switch a.Type {
	case "bearer":
		if !envNameRe.MatchString(a.TokenEnv) {
			return fmt.Errorf("bearer auth requires valid tokenEnv")
		}
	case "basic":
		if a.Username == "" || !envNameRe.MatchString(a.PasswordEnv) {
			return fmt.Errorf("basic auth requires username and valid passwordEnv")
		}
	case "header":
		if !headerTokenRe.MatchString(a.Header) {
			return fmt.Errorf("header auth requires a valid HTTP header name")
		}
		canonical := http.CanonicalHeaderKey(a.Header)
		if forbiddenInjectHeaders[canonical] {
			return fmt.Errorf("header auth cannot target forbidden header %q", canonical)
		}
		if !envNameRe.MatchString(a.TokenEnv) {
			return fmt.Errorf("header auth requires valid tokenEnv")
		}
	default:
		return fmt.Errorf("unsupported auth type %q (expected bearer, basic, or header)", a.Type)
	}
	return nil
}

// BuildHeader constructs the upstream auth header name and value from the Egress Proxy's environment.
func (a AuthConfig) BuildHeader(lookupEnv func(string) (string, bool)) (string, string, bool) {
	switch a.Type {
	case "bearer":
		tok, ok := lookupEnv(a.TokenEnv)
		if !ok || tok == "" {
			return "", "", false
		}
		return "Authorization", "Bearer " + tok, true
	case "basic":
		pass, ok := lookupEnv(a.PasswordEnv)
		if !ok || pass == "" {
			return "", "", false
		}
		return "Authorization", "Basic " + base64.StdEncoding.EncodeToString([]byte(a.Username+":"+pass)), true
	case "header":
		tok, ok := lookupEnv(a.TokenEnv)
		if !ok || tok == "" {
			return "", "", false
		}
		return http.CanonicalHeaderKey(a.Header), tok, true
	default:
		return "", "", false
	}
}

func normalizeHost(host string) string {
	return strings.ToLower(strings.TrimSuffix(host, "."))
}

func isValidDomain(host string) bool {
	if _, err := netip.ParseAddr(host); err == nil {
		return false
	}
	return domainRe.MatchString(host)
}

// LoadConfig reads and validates a JSON config file.
func LoadConfig(path string) (*Config, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read config %q: %w", path, err)
	}
	return ParseConfig(data)
}

// ParseConfig parses and strictly validates Egress Proxy JSON configuration.
func ParseConfig(data []byte) (*Config, error) {
	var cfg Config
	dec := json.NewDecoder(strings.NewReader(string(data)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&cfg); err != nil {
		return nil, fmt.Errorf("invalid config JSON: %w", err)
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return nil, fmt.Errorf("invalid config JSON: unexpected trailing data")
	}

	for _, d := range cfg.AllowDomains {
		if !isValidDomain(d) {
			return nil, fmt.Errorf("allowDomains entry %q must be a valid lower-case hostname (not an IP)", d)
		}
	}

	seen := make(map[string]struct{}, len(cfg.InjectRoutes))
	for i := range cfg.InjectRoutes {
		r := &cfg.InjectRoutes[i]
		if !routeIDRe.MatchString(r.ID) || r.ID == "healthz" || r.ID == "status" {
			return nil, fmt.Errorf("injectRoutes[%d]: invalid or reserved route id %q", i, r.ID)
		}
		if _, dup := seen[r.ID]; dup {
			return nil, fmt.Errorf("injectRoutes[%d]: duplicate route id %q", i, r.ID)
		}
		seen[r.ID] = struct{}{}

		u, err := url.Parse(r.Upstream)
		if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil ||
			(u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" {
			return nil, fmt.Errorf("injectRoutes[%d] (%s): upstream %q must be a valid https:// origin without path, query, or userinfo", i, r.ID, r.Upstream)
		}
		r.upstreamURL = u

		if r.AllowedPathRegex != "" {
			re, err := regexp.Compile(r.AllowedPathRegex)
			if err != nil {
				return nil, fmt.Errorf("injectRoutes[%d] (%s): invalid allowedPathRegex: %w", i, r.ID, err)
			}
			r.pathPattern = re
		}

		if err := r.Auth.Validate(); err != nil {
			return nil, fmt.Errorf("injectRoutes[%d] (%s): %w", i, r.ID, err)
		}
	}

	return &cfg, nil
}

// AllowsDomain reports whether host is an exact match or subdomain of any allowlisted domain.
func (c *Config) AllowsDomain(host string) bool {
	h := normalizeHost(host)
	if !isValidDomain(h) {
		return false
	}
	for _, d := range c.AllowDomains {
		if h == d || strings.HasSuffix(h, "."+d) {
			return true
		}
	}
	return false
}
