package main

import (
	"encoding/json"
	"fmt"
	"net/netip"
	"net/url"
	"os"
	"regexp"
	"strings"
)

var (
	domainRe  = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$`)
	routeIDRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]*$`)
	envNameRe = regexp.MustCompile(`^[A-Z_][A-Z0-9_]*$`)
)

// Config is the validated runtime configuration for egress-proxy.
type Config struct {
	AllowDomains []string      `json:"allowDomains"`
	InjectRoutes []InjectRoute `json:"injectRoutes"`
}

// InjectRoute maps /<ID>/* on the reverse proxy to an HTTPS upstream with secret injection.
type InjectRoute struct {
	ID               string     `json:"id"`
	Upstream         string     `json:"upstream"`
	AllowedPathRegex string     `json:"allowedPathRegex,omitempty"`
	Auth             AuthConfig `json:"auth"`

	upstreamURL *url.URL
	pathPattern *regexp.Regexp
}

// AuthConfig describes how a Named Secret is injected from egress-proxy's environment.
type AuthConfig struct {
	Type        string `json:"type"`
	TokenEnv    string `json:"tokenEnv,omitempty"`
	Username    string `json:"username,omitempty"`
	PasswordEnv string `json:"passwordEnv,omitempty"`
}

// LoadConfig reads and validates a JSON config file.
func LoadConfig(path string) (*Config, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read config %q: %w", path, err)
	}
	return ParseConfig(data)
}

// ParseConfig parses and strictly validates egress-proxy JSON configuration.
func ParseConfig(data []byte) (*Config, error) {
	var cfg Config
	dec := json.NewDecoder(strings.NewReader(string(data)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&cfg); err != nil {
		return nil, fmt.Errorf("invalid config JSON: %w", err)
	}

	for _, d := range cfg.AllowDomains {
		if _, err := netip.ParseAddr(d); err == nil {
			return nil, fmt.Errorf("allowDomains entry %q must be a hostname, not an IP address", d)
		}
		if !domainRe.MatchString(d) {
			return nil, fmt.Errorf("allowDomains entry %q is not a valid lower-case hostname", d)
		}
	}

	seen := make(map[string]struct{}, len(cfg.InjectRoutes))
	for i := range cfg.InjectRoutes {
		r := &cfg.InjectRoutes[i]
		if !routeIDRe.MatchString(r.ID) {
			return nil, fmt.Errorf("injectRoutes[%d]: invalid route id %q", i, r.ID)
		}
		if _, dup := seen[r.ID]; dup {
			return nil, fmt.Errorf("injectRoutes[%d]: duplicate route id %q", i, r.ID)
		}
		seen[r.ID] = struct{}{}

		u, err := url.Parse(r.Upstream)
		if err != nil || u.Scheme != "https" || u.Host == "" {
			return nil, fmt.Errorf("injectRoutes[%d] (%s): upstream %q must be a valid https:// URL", i, r.ID, r.Upstream)
		}
		r.upstreamURL = u

		if r.AllowedPathRegex != "" {
			re, err := regexp.Compile(r.AllowedPathRegex)
			if err != nil {
				return nil, fmt.Errorf("injectRoutes[%d] (%s): invalid allowedPathRegex: %w", i, r.ID, err)
			}
			r.pathPattern = re
		}

		switch r.Auth.Type {
		case "bearer":
			if !envNameRe.MatchString(r.Auth.TokenEnv) {
				return nil, fmt.Errorf("injectRoutes[%d] (%s): bearer auth requires valid tokenEnv", i, r.ID)
			}
		case "basic":
			if r.Auth.Username == "" || !envNameRe.MatchString(r.Auth.PasswordEnv) {
				return nil, fmt.Errorf("injectRoutes[%d] (%s): basic auth requires username and valid passwordEnv", i, r.ID)
			}
		default:
			return nil, fmt.Errorf("injectRoutes[%d] (%s): unsupported auth type %q (expected bearer or basic)", i, r.ID, r.Auth.Type)
		}
	}

	return &cfg, nil
}

// AllowsDomain reports whether host is an exact match or subdomain of any allowlisted domain.
func (c *Config) AllowsDomain(host string) bool {
	h := strings.ToLower(strings.TrimSuffix(host, "."))
	if _, err := netip.ParseAddr(h); err == nil {
		return false
	}
	if !domainRe.MatchString(h) {
		return false
	}
	for _, d := range c.AllowDomains {
		if h == d || strings.HasSuffix(h, "."+d) {
			return true
		}
	}
	return false
}
