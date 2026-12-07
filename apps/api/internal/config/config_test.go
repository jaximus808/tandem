package config

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// setRequired isolates Load() from the developer's real ~/.tandem and pins the
// posture under test to TANDEM_AUTH=google, where the SSRF opt-in is strict.
// (Local mode defaults the flag ON — see TestLocalModeAllowsPrivateWebhooks.)
func setRequired(t *testing.T) {
	t.Helper()
	t.Setenv("TANDEM_DATA_DIR", t.TempDir())
	t.Setenv("JWT_SECRET", "secret")
	t.Setenv("TANDEM_AUTH", "google")
	t.Setenv("GOOGLE_CLIENT_ID", "client-id")
}

// TANDEM_WEBHOOKS_ALLOW_PRIVATE turns off the webhook delivery worker's SSRF
// guard, so it has to fail closed: only the two documented values enable it, and
// anything ambiguous leaves prod's posture alone.
func TestWebhooksAllowPrivateTargetsIsStrictOptIn(t *testing.T) {
	cases := []struct {
		raw  string
		want bool
	}{
		{"1", true},
		{"true", true},
		{" true ", true}, // whitespace from a docker env file is not a typo
		{"", false},      // unset — the default, and the only prod-safe value
		{"0", false},
		{"false", false},
		{"TRUE", false}, // case-sensitive on purpose: an opt-in to an unsafe
		{"yes", false},  // behaviour should not have fuzzy spellings
		{"maybe", false},
	}
	for _, tc := range cases {
		t.Run("value="+tc.raw, func(t *testing.T) {
			setRequired(t)
			t.Setenv("TANDEM_WEBHOOKS_ALLOW_PRIVATE", tc.raw)

			cfg, err := Load()
			if err != nil {
				t.Fatalf("Load: %v", err)
			}
			if cfg.WebhooksAllowPrivateTargets != tc.want {
				t.Errorf("WebhooksAllowPrivateTargets = %v for %q, want %v",
					cfg.WebhooksAllowPrivateTargets, tc.raw, tc.want)
			}
		})
	}
}

// The flag is absent from the environment entirely, not merely empty — the case
// every real deployment other than local dev is in.
func TestWebhooksAllowPrivateTargetsDefaultsOff(t *testing.T) {
	setRequired(t)
	// t.Setenv records the pre-test value and restores it on cleanup; unsetting
	// afterwards gives a genuinely absent var without leaking it out of the test.
	t.Setenv("TANDEM_WEBHOOKS_ALLOW_PRIVATE", "")
	if err := os.Unsetenv("TANDEM_WEBHOOKS_ALLOW_PRIVATE"); err != nil {
		t.Fatalf("unset: %v", err)
	}

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.WebhooksAllowPrivateTargets {
		t.Error("the SSRF guard must be ON when TANDEM_WEBHOOKS_ALLOW_PRIVATE is unset")
	}
}

// Local mode is the default and needs NO environment: the data dir is created,
// the JWT secret is generated once and reused on the next Load.
func TestLocalModeNeedsNoEnv(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("TANDEM_DATA_DIR", dir)
	t.Setenv("JWT_SECRET", "")
	t.Setenv("TANDEM_AUTH", "")
	t.Setenv("GOOGLE_CLIENT_ID", "")

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if !cfg.Local() || cfg.AuthMode != AuthModeNone {
		t.Fatalf("AuthMode = %q, want none", cfg.AuthMode)
	}
	if cfg.DataDir != dir {
		t.Errorf("DataDir = %q, want %q", cfg.DataDir, dir)
	}
	if want := filepath.Join(dir, "tandem.db"); cfg.DBPath != want {
		t.Errorf("DBPath = %q, want %q", cfg.DBPath, want)
	}
	if want := filepath.Join(dir, "images"); cfg.ImageDir != want {
		t.Errorf("ImageDir = %q, want %q", cfg.ImageDir, want)
	}
	if len(cfg.JWTSecret) != 64 {
		t.Fatalf("generated JWTSecret = %q, want 64 hex chars", cfg.JWTSecret)
	}
	again, err := Load()
	if err != nil {
		t.Fatalf("second Load: %v", err)
	}
	if again.JWTSecret != cfg.JWTSecret {
		t.Errorf("JWT secret not persisted: %q then %q", cfg.JWTSecret, again.JWTSecret)
	}
	fi, err := os.Stat(filepath.Join(dir, "secret"))
	if err != nil {
		t.Fatalf("secret file: %v", err)
	}
	if fi.Mode().Perm() != 0o600 {
		t.Errorf("secret file mode = %o, want 600", fi.Mode().Perm())
	}
}

// The only receiver a local install ever has is a `tdmcli listen` on the
// same machine, so local mode allows private targets unless told otherwise.
func TestLocalModeAllowsPrivateWebhooks(t *testing.T) {
	cases := []struct {
		raw  string
		want bool
	}{
		{"", true},
		{"1", true},
		{"true", true},
		{"0", false},
		{"false", false},
		{"maybe", true},
	}
	for _, tc := range cases {
		t.Run("value="+tc.raw, func(t *testing.T) {
			t.Setenv("TANDEM_DATA_DIR", t.TempDir())
			t.Setenv("JWT_SECRET", "secret")
			t.Setenv("TANDEM_AUTH", "none")
			t.Setenv("TANDEM_WEBHOOKS_ALLOW_PRIVATE", tc.raw)
			cfg, err := Load()
			if err != nil {
				t.Fatalf("Load: %v", err)
			}
			if cfg.WebhooksAllowPrivateTargets != tc.want {
				t.Errorf("WebhooksAllowPrivateTargets = %v for %q, want %v", cfg.WebhooksAllowPrivateTargets, tc.raw, tc.want)
			}
		})
	}
}

// TDM-133: local mode hands every browser that loads the board the owner's
// session, so it listens on loopback only. TANDEM_AUTH=google listens on all
// interfaces, and TANDEM_BIND wins in either mode.
func TestListenAddr(t *testing.T) {
	cases := []struct {
		name, auth, bind, port, want string
	}{
		{"local mode by default", "", "", "", "127.0.0.1:7891"},
		{"local mode named", "none", "", "8080", "127.0.0.1:8080"},
		{"google: all interfaces", "google", "", "", ":7891"},
		{"TANDEM_BIND in local mode", "none", "0.0.0.0", "", "0.0.0.0:7891"},
		{"TANDEM_BIND in google mode", "google", "10.0.0.5", "9000", "10.0.0.5:9000"},
		{"TANDEM_BIND ipv6", "", "::1", "", "[::1]:7891"},
		{"TANDEM_BIND bracketed ipv6", "", " [::1] ", "", "[::1]:7891"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("TANDEM_DATA_DIR", t.TempDir())
			t.Setenv("JWT_SECRET", "secret")
			t.Setenv("GOOGLE_CLIENT_ID", "client-id")
			t.Setenv("TANDEM_AUTH", tc.auth)
			t.Setenv("TANDEM_BIND", tc.bind)
			t.Setenv("PORT", tc.port)
			cfg, err := Load()
			if err != nil {
				t.Fatalf("Load: %v", err)
			}
			if got := cfg.ListenAddr(); got != tc.want {
				t.Errorf("ListenAddr() = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestGoogleModeRequiresClientID(t *testing.T) {
	t.Setenv("TANDEM_DATA_DIR", t.TempDir())
	t.Setenv("JWT_SECRET", "secret")
	t.Setenv("TANDEM_AUTH", "google")
	t.Setenv("GOOGLE_CLIENT_ID", "")
	if _, err := Load(); err == nil {
		t.Fatal("TANDEM_AUTH=google without GOOGLE_CLIENT_ID must fail to load")
	}
	t.Setenv("TANDEM_AUTH", "basic")
	t.Setenv("GOOGLE_CLIENT_ID", "x")
	if _, err := Load(); err == nil {
		t.Fatal("unknown TANDEM_AUTH must fail to load")
	}
}

// TANDEM_STALE_GRACE (TDM-66): how long past its claim lease a quiet task is
// left before the server fails it. Default 15m; 0 turns the worker off.
func TestStaleGrace(t *testing.T) {
	cases := []struct {
		raw     string
		want    time.Duration
		wantErr bool
	}{
		{"", 15 * time.Minute, false},
		{"0", 0, false},
		{"0s", 0, false},
		{"45m", 45 * time.Minute, false},
		{"1h", time.Hour, false},
		{"-5m", 0, true},
		{"15", 0, true}, // a Go duration needs its unit
		{"soon", 0, true},
	}
	for _, tc := range cases {
		t.Run("value="+tc.raw, func(t *testing.T) {
			setRequired(t)
			t.Setenv("TANDEM_STALE_GRACE", tc.raw)
			cfg, err := Load()
			if tc.wantErr {
				if err == nil {
					t.Fatalf("Load accepted TANDEM_STALE_GRACE=%q", tc.raw)
				}
				return
			}
			if err != nil {
				t.Fatalf("Load: %v", err)
			}
			if cfg.StaleGrace != tc.want {
				t.Errorf("StaleGrace = %s for %q, want %s", cfg.StaleGrace, tc.raw, tc.want)
			}
		})
	}
}
