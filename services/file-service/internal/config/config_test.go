package config

import (
	"crypto/rand"
	"encoding/base64"
	"io"
	"os"
	"reflect"
	"strconv"
	"strings"
	"testing"

	"github.com/nicrepository/nchat/services/file-service/internal/domain"
)

// testMasterKey generates a key at run time; no key literal is committed.
func testMasterKey(t *testing.T) string {
	t.Helper()
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("generate key: %v", err)
	}
	return base64.StdEncoding.EncodeToString(key)
}

func testJWTSecret(t *testing.T) string {
	t.Helper()
	secret := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, secret); err != nil {
		t.Fatalf("generate secret: %v", err)
	}
	return base64.RawStdEncoding.EncodeToString(secret)
}

// enableUploads sets the full happy-path environment, so each test only has to
// override the one variable it exercises.
func enableUploads(t *testing.T) {
	t.Helper()
	t.Setenv("FILE_UPLOADS_ENABLED", "true")
	t.Setenv("DATABASE_URL", "postgres://nchat@localhost:5432/nchat")
	t.Setenv("AUTH_JWT_HMAC_SECRET", testJWTSecret(t))
	t.Setenv("FILE_ENCRYPTION_MASTER_KEY", testMasterKey(t))
	t.Setenv("FILE_ENCRYPTION_MASTER_KEY_ID", "kek-test-active")
	t.Setenv("SEAWEEDFS_FILER_URL", "http://seaweedfs-filer:8888")
}

func TestEnterpriseProfilesFailClosed(t *testing.T) {
	for _, flag := range []string{"FILE_ENTERPRISE_DATA_ENABLED", "FILE_ENTERPRISE_OFFICE_ENABLED", "FILE_ENTERPRISE_ARCHIVES_ENABLED"} {
		t.Run(flag, func(t *testing.T) {
			enableUploads(t)
			t.Setenv(flag, "invalid")
			if err := Load().Validate(); err == nil {
				t.Fatal("invalid profile accepted")
			}
			t.Setenv(flag, "true")
			t.Setenv("FILE_MALWARE_SCAN_REQUIRED", "false")
			t.Setenv("APP_ENV", "test")
			if err := Load().Validate(); err == nil {
				t.Fatal("enterprise profile bypassed antimalware")
			}
		})
	}
}

func TestLoadDefaults(t *testing.T) {
	unsetAppEnv(t)
	cfg := Load()
	// APP_ENV has no default on purpose: an absent value must stay absent so it
	// cannot be mistaken for a declared development environment.
	if cfg.ServiceName != "file-service" || cfg.Env != "" || cfg.Port != 8083 {
		t.Fatalf("unexpected identity defaults: %+v", cfg)
	}
	if cfg.ReadHeaderTimeoutSeconds != 5 {
		t.Fatalf("expected 5s read-header timeout, got %d", cfg.ReadHeaderTimeoutSeconds)
	}
	if cfg.ReadTimeoutSeconds != defaultReadTimeoutSeconds || cfg.WriteTimeoutSeconds != defaultWriteTimeoutSeconds {
		t.Fatalf("unexpected body timeouts: %+v", cfg)
	}
	if cfg.UploadsEnabled {
		t.Fatal("uploads must stay disabled by default")
	}
	if !cfg.MalwareScanRequired {
		t.Fatal("malware scan must be required by default")
	}
	if cfg.AuthJWTIssuer != defaultJWTIssuer || cfg.AuthJWTAudience != defaultJWTAudience {
		t.Fatalf("unexpected jwt defaults: %+v", cfg)
	}
	if cfg.SeaweedFSTimeoutSeconds != defaultSeaweedFSTimeoutSeconds {
		t.Fatalf("unexpected storage timeout: %d", cfg.SeaweedFSTimeoutSeconds)
	}
}

// FILE_MAX_UPLOAD_BYTES is a deployment ceiling, not the RF-32 limit (issue
// #458): the limit is administrative and read per request from the destination
// workspace. Defaulting the ceiling to the domain maximum is what keeps it from
// binding out of the box, so the administrative value is what applies.
func TestLoadDefaultsMaxUploadToTheDomainCeiling(t *testing.T) {
	cfg := Load()
	if cfg.MaxUploadBytes != domain.MaxMaxUploadBytes {
		t.Fatalf("expected the domain ceiling of %d, got %d",
			domain.MaxMaxUploadBytes, cfg.MaxUploadBytes)
	}
	if cfg.MaxUploadBytes < domain.DefaultMaxUploadBytes {
		t.Fatal("the ceiling must never narrow the RF-32 default on its own")
	}
}

func TestLoadUsesEnvironmentOverrides(t *testing.T) {
	t.Setenv("APP_ENV", "test")
	t.Setenv("PORT", "18083")
	t.Setenv("FILE_MAX_UPLOAD_BYTES", "10485760")
	t.Setenv("FILE_MALWARE_SCAN_REQUIRED", "false")
	t.Setenv("SEAWEEDFS_FILER_URL", "  http://filer:8888  ")

	cfg := Load()
	if cfg.Env != "test" || cfg.Port != 18083 {
		t.Fatalf("expected env/port overrides, got %+v", cfg)
	}
	if cfg.MaxUploadBytes != 10485760 {
		t.Fatalf("expected the configured cap, got %d", cfg.MaxUploadBytes)
	}
	if cfg.MalwareScanRequired {
		t.Fatal("expected the scan requirement to be overridable")
	}
	if cfg.SeaweedFSFilerURL != "http://filer:8888" {
		t.Fatalf("expected a trimmed filer URL, got %q", cfg.SeaweedFSFilerURL)
	}
}

func TestLoadFallsBackOnNonPositiveTimeouts(t *testing.T) {
	t.Setenv("READ_HEADER_TIMEOUT_SECONDS", "0")
	t.Setenv("READ_TIMEOUT_SECONDS", "0")
	t.Setenv("WRITE_TIMEOUT_SECONDS", "-5")
	t.Setenv("DB_CONNECT_TIMEOUT_SECONDS", "0")
	t.Setenv("SEAWEEDFS_TIMEOUT_SECONDS", "-1")

	cfg := Load()
	if cfg.ReadHeaderTimeoutSeconds != 5 ||
		cfg.ReadTimeoutSeconds != defaultReadTimeoutSeconds ||
		cfg.WriteTimeoutSeconds != defaultWriteTimeoutSeconds ||
		cfg.DBConnectTimeoutSeconds != 5 ||
		cfg.SeaweedFSTimeoutSeconds != defaultSeaweedFSTimeoutSeconds {
		t.Fatalf("expected fallbacks for non-positive timeouts, got %+v", cfg)
	}
}

func TestValidatePassesWhileUploadsAreDisabled(t *testing.T) {
	// No database, no key, no storage: a health-only deployment stays valid.
	if err := Load().Validate(); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestValidateAcceptsAFullyConfiguredService(t *testing.T) {
	enableUploads(t)
	if err := Load().Validate(); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestValidateRejectsInvalidBooleans(t *testing.T) {
	t.Run("uploads enabled", func(t *testing.T) {
		t.Setenv("FILE_UPLOADS_ENABLED", "maybe")
		assertValidationError(t, Load(), "FILE_UPLOADS_ENABLED")
	})
	t.Run("scan required", func(t *testing.T) {
		t.Setenv("FILE_MALWARE_SCAN_REQUIRED", "sometimes")
		assertValidationError(t, Load(), "FILE_MALWARE_SCAN_REQUIRED")
	})
}

func TestValidateRejectsUnusableUploadCaps(t *testing.T) {
	tests := []struct {
		name  string
		value string
	}{
		{name: "not a number", value: "fifty"},
		{name: "zero", value: "0"},
		{name: "negative", value: "-1"},
		{name: "below the floor", value: strconv.FormatInt(domain.MinMaxUploadBytes-1, 10)},
		{name: "above the ceiling", value: strconv.FormatInt(domain.MaxMaxUploadBytes+1, 10)},
		// The ceiling shares the administrative policy's value space, so it is
		// held to the same whole-MiB rule rather than to a looser one of its own.
		{name: "not a whole MiB", value: "1572864"},
		{name: "one byte above a whole MiB", value: strconv.FormatInt(domain.MinMaxUploadBytes+1, 10)},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			enableUploads(t)
			t.Setenv("FILE_MAX_UPLOAD_BYTES", tt.value)
			assertValidationError(t, Load(), "FILE_MAX_UPLOAD_BYTES")
		})
	}
}

func TestValidateAcceptsTheBoundsThemselves(t *testing.T) {
	for _, value := range []int64{
		domain.MinMaxUploadBytes, domain.DefaultMaxUploadBytes, domain.MaxMaxUploadBytes,
	} {
		enableUploads(t)
		t.Setenv("FILE_MAX_UPLOAD_BYTES", strconv.FormatInt(value, 10))
		if err := Load().Validate(); err != nil {
			t.Fatalf("expected %d to be accepted, got %v", value, err)
		}
	}
}

func TestValidateRequiresEveryUploadDependency(t *testing.T) {
	tests := []struct {
		name    string
		key     string
		value   string
		message string
	}{
		{name: "database", key: "DATABASE_URL", value: "", message: "database URL"},
		{name: "short jwt secret", key: "AUTH_JWT_HMAC_SECRET", value: "too-short", message: "JWT HMAC secret"},
		{name: "empty jwt issuer", key: "AUTH_JWT_ISSUER", value: "  ", message: "JWT issuer"},
		{name: "empty jwt audience", key: "AUTH_JWT_AUDIENCE", value: "", message: "JWT audience"},
		{name: "missing master key", key: "FILE_ENCRYPTION_MASTER_KEY", value: "", message: "FILE_ENCRYPTION_MASTER_KEY"},
		{name: "non base64 master key", key: "FILE_ENCRYPTION_MASTER_KEY", value: "%%%", message: "FILE_ENCRYPTION_MASTER_KEY"},
		{name: "short master key", key: "FILE_ENCRYPTION_MASTER_KEY", value: base64.StdEncoding.EncodeToString(make([]byte, 16)), message: "FILE_ENCRYPTION_MASTER_KEY"},
		{name: "31 byte master key", key: "FILE_ENCRYPTION_MASTER_KEY", value: base64.StdEncoding.EncodeToString(make([]byte, 31)), message: "FILE_ENCRYPTION_MASTER_KEY"},
		{name: "33 byte master key", key: "FILE_ENCRYPTION_MASTER_KEY", value: base64.StdEncoding.EncodeToString(make([]byte, 33)), message: "FILE_ENCRYPTION_MASTER_KEY"},
		{name: "missing key id", key: "FILE_ENCRYPTION_MASTER_KEY_ID", value: "", message: "FILE_ENCRYPTION_MASTER_KEY_ID"},
		{name: "invalid key id", key: "FILE_ENCRYPTION_MASTER_KEY_ID", value: "Not A Key Id", message: "FILE_ENCRYPTION_MASTER_KEY_ID"},
		{name: "malformed previous keys", key: "FILE_ENCRYPTION_PREVIOUS_KEYS", value: "no-separator-here", message: "FILE_ENCRYPTION_PREVIOUS_KEYS"},
		{name: "previous key of the wrong length", key: "FILE_ENCRYPTION_PREVIOUS_KEYS", value: "kek-old:" + base64.StdEncoding.EncodeToString(make([]byte, 31)), message: "FILE_ENCRYPTION_PREVIOUS_KEYS"},
		{name: "previous key shadowing the active id", key: "FILE_ENCRYPTION_PREVIOUS_KEYS", value: "kek-test-active:" + base64.StdEncoding.EncodeToString(make([]byte, 32)), message: "FILE_ENCRYPTION_PREVIOUS_KEYS"},
		{name: "missing filer url", key: "SEAWEEDFS_FILER_URL", value: "", message: "SEAWEEDFS_FILER_URL"},
		//nolint:gosec // G101: inert fixture asserting that a credentialed endpoint is refused.
		{name: "filer url with credentials", key: "SEAWEEDFS_FILER_URL", value: "http://user:pass@filer:8888", message: "SEAWEEDFS_FILER_URL"},
		{name: "filer url with query", key: "SEAWEEDFS_FILER_URL", value: "http://filer:8888?a=b", message: "SEAWEEDFS_FILER_URL"},
		{name: "filer url with fragment", key: "SEAWEEDFS_FILER_URL", value: "http://filer:8888#f", message: "SEAWEEDFS_FILER_URL"},
		{name: "filer url with path", key: "SEAWEEDFS_FILER_URL", value: "http://filer:8888/buckets", message: "SEAWEEDFS_FILER_URL"},
		{name: "filer url with wrong scheme", key: "SEAWEEDFS_FILER_URL", value: "file:///etc/passwd", message: "SEAWEEDFS_FILER_URL"},
		{name: "filer url without host", key: "SEAWEEDFS_FILER_URL", value: "http://", message: "SEAWEEDFS_FILER_URL"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			enableUploads(t)
			t.Setenv(tt.key, tt.value)
			assertValidationError(t, Load(), tt.message)
		})
	}
}

func TestValidateNeverEchoesTheMasterKey(t *testing.T) {
	secret := base64.StdEncoding.EncodeToString(make([]byte, 20))
	enableUploads(t)
	t.Setenv("FILE_ENCRYPTION_MASTER_KEY", secret)
	t.Setenv("FILE_ENCRYPTION_PREVIOUS_KEYS", "kek-old:"+secret)

	err := Load().Validate()
	if err == nil {
		t.Fatal("expected a validation error")
	}
	if strings.Contains(err.Error(), secret) {
		t.Fatal("the configured key must never appear in an error message")
	}
}

// A rotation in progress — one active key plus the previous one kept only for
// reading — must start.
func TestValidateAcceptsAKeyRingUnderRotation(t *testing.T) {
	enableUploads(t)
	t.Setenv("FILE_ENCRYPTION_PREVIOUS_KEYS", "kek-2026-01:"+testMasterKey(t))
	cfg := Load()
	if err := cfg.Validate(); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if cfg.EncryptionMasterKeyID != "kek-test-active" {
		t.Fatalf("unexpected active key id %q", cfg.EncryptionMasterKeyID)
	}
}

// Uploads disabled means no key is required at all: the service stays
// health-only exactly as before, instead of refusing to start.
func TestValidateDoesNotRequireKeysWhileUploadsAreDisabled(t *testing.T) {
	t.Setenv("FILE_UPLOADS_ENABLED", "false")
	t.Setenv("FILE_ENCRYPTION_MASTER_KEY", "")
	t.Setenv("FILE_ENCRYPTION_MASTER_KEY_ID", "")
	if err := Load().Validate(); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestValidateAcceptsHTTPSFilerURL(t *testing.T) {
	enableUploads(t)
	t.Setenv("SEAWEEDFS_FILER_URL", "https://filer.internal/")
	if err := Load().Validate(); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
}

func assertValidationError(t *testing.T, cfg Config, contains string) {
	t.Helper()
	err := cfg.Validate()
	if err == nil {
		t.Fatalf("expected a validation error mentioning %q", contains)
	}
	if !strings.Contains(err.Error(), contains) {
		t.Fatalf("expected the error to mention %q, got %v", contains, err)
	}
}

// unsetAppEnv removes APP_ENV for one test and restores whatever the machine
// had afterwards. t.Setenv is called first purely to register that restoration,
// so the suite never depends on the ambient environment.
func unsetAppEnv(t *testing.T) {
	t.Helper()
	t.Setenv("APP_ENV", "placeholder-restored-by-cleanup")
	if err := os.Unsetenv("APP_ENV"); err != nil {
		t.Fatalf("unset APP_ENV: %v", err)
	}
}

// SECURITY.md requires the scan gate to hold wherever it applies, so the escape
// hatch must be refused unless the deployment explicitly declares itself a
// development environment.
//
// The rule is a positive match against an allowlist, not the absence of a
// production marker: an APP_ENV that is missing, empty, whitespace, misspelled
// or simply unknown must be refused exactly like APP_ENV=production.
func TestValidateRefusesToDisableTheScanGateWithoutAnExplicitDevelopmentEnv(t *testing.T) {
	tests := []struct {
		name  string
		env   string
		unset bool
	}{
		{name: "absent", unset: true},
		{name: "empty", env: ""},
		{name: "whitespace", env: "   "},
		{name: "unknown", env: "unknown"},
		{name: "production", env: "production"},
		{name: "prod", env: "prod"},
		{name: "staging", env: "staging"},
		{name: "stage", env: "stage"},
		{name: "STAGING", env: "STAGING"},
		{name: "nchat-staging", env: "nchat-staging"},
		{name: "homolog", env: "homolog"},
		{name: "typo developmnt", env: "developmnt"},
		{name: "near miss dev-environment", env: "dev-environment"},
		{name: "prefix of a dev value", env: "development-like"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			enableUploads(t)
			if tt.unset {
				unsetAppEnv(t)
			} else {
				t.Setenv("APP_ENV", tt.env)
			}
			t.Setenv("FILE_MALWARE_SCAN_REQUIRED", "false")

			assertValidationError(t, Load(), "FILE_MALWARE_SCAN_REQUIRED")
			// The message names the allowlist, so the failure is actionable
			// without reading the source.
			assertValidationError(t, Load(), "APP_ENV")
			assertValidationError(t, Load(), "nchat-dev")
		})
	}
}

// The absent case is the regression this closes: before, an unset APP_ENV was
// defaulted to "development" and silently granted the exception.
func TestAbsentAppEnvIsNeverTreatedAsDevelopment(t *testing.T) {
	unsetAppEnv(t)
	if cfg := Load(); cfg.Env != "" {
		t.Fatalf("an absent APP_ENV must stay empty, got %q", cfg.Env)
	}
	if isExplicitDevelopmentEnvironment("") {
		t.Fatal("an empty APP_ENV must not count as a development environment")
	}
}

// The allowlist is the single decision point, so it is asserted directly as
// well as through Validate.
func TestExplicitDevelopmentEnvironmentAllowlist(t *testing.T) {
	for _, allowed := range []string{
		"development", "dev", "local", "test", "nchat-dev",
		"Development", "DEV", " local ", "NCHAT-DEV",
	} {
		if !isExplicitDevelopmentEnvironment(allowed) {
			t.Fatalf("%q must be recognised as an explicit development environment", allowed)
		}
	}
	for _, refused := range []string{
		"", "   ", "\t", "unknown", "staging", "stage", "production", "prod",
		"homolog", "developmnt", "dev-server", "localhost", "testing", "nchat-prod",
	} {
		if isExplicitDevelopmentEnvironment(refused) {
			t.Fatalf("%q must not be recognised as a development environment", refused)
		}
	}
}

// The scan gate staying on is the safe combination, so an absent APP_ENV must
// not block a service that never asked for the exception.
func TestAbsentAppEnvIsFineWhileTheScanGateHolds(t *testing.T) {
	enableUploads(t)
	unsetAppEnv(t)
	t.Setenv("FILE_MALWARE_SCAN_REQUIRED", "true")
	if err := Load().Validate(); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
}

// With uploads disabled the service is health-only and validates nothing about
// scanning or keys, whatever APP_ENV says.
func TestHealthOnlyModeIsUnaffectedByAnAbsentAppEnv(t *testing.T) {
	t.Setenv("FILE_UPLOADS_ENABLED", "false")
	t.Setenv("FILE_MALWARE_SCAN_REQUIRED", "false")
	unsetAppEnv(t)

	cfg := Load()
	if err := cfg.Validate(); err != nil {
		t.Fatalf("health-only mode must still start: %v", err)
	}
	if cfg.UploadsEnabled {
		t.Fatal("uploads must stay disabled")
	}
}

func TestValidateAllowsDisablingTheScanGateInDevelopment(t *testing.T) {
	// The values the overlays and the local stack actually use, plus the
	// case- and whitespace-insensitive forms of them.
	for _, env := range []string{
		"development", "dev", "local", "test", "nchat-dev", "Development", "DEV", " local ",
	} {
		t.Run("allowed in "+env, func(t *testing.T) {
			enableUploads(t)
			t.Setenv("APP_ENV", env)
			t.Setenv("FILE_MALWARE_SCAN_REQUIRED", "false")
			if err := Load().Validate(); err != nil {
				t.Fatalf("expected %q to allow the dev-only escape hatch, got %v", env, err)
			}
		})
	}
}

// Keeping the gate on is valid in every environment, including the deployed ones.
func TestValidateAcceptsTheScanGateEverywhere(t *testing.T) {
	for _, env := range []string{"development", "staging", "production"} {
		enableUploads(t)
		t.Setenv("APP_ENV", env)
		t.Setenv("FILE_MALWARE_SCAN_REQUIRED", "true")
		if err := Load().Validate(); err != nil {
			t.Fatalf("expected %q to be valid, got %v", env, err)
		}
	}
}

// --- antimalware scanner (RF-22) ----------------------------------------

// An absent scanner address is a supported deployment, and — this is the point
// — it must not relax the gate. Without a daemon the worker does not run, so
// uploads stay in pending_scan; what must never happen is an absent address
// being read as "no scan needed".
func TestAnAbsentScannerAddressDoesNotRelaxTheScanGate(t *testing.T) {
	enableUploads(t)
	unsetAppEnv(t)
	t.Setenv("FILE_MALWARE_SCANNER_ADDRESS", "")

	cfg := Load()
	if cfg.MalwareScannerAddress != "" {
		t.Fatalf("scanner address = %q, want empty", cfg.MalwareScannerAddress)
	}
	if !cfg.MalwareScanRequired {
		t.Fatal("an absent scanner address turned the scan gate off")
	}
	if err := cfg.Validate(); err != nil {
		t.Fatalf("Validate: %v", err)
	}
}

func TestValidateRejectsAMalformedScannerAddress(t *testing.T) {
	for name, address := range map[string]string{
		"no port":        "clamav",
		"a URL":          "tcp://clamav:3310",
		"non-numeric":    "clamav:threeThreeOne",
		"port too large": "clamav:70000",
		"port zero":      "clamav:0",
		"no host":        ":3310",
	} {
		t.Run(name, func(t *testing.T) {
			enableUploads(t)
			unsetAppEnv(t)
			t.Setenv("FILE_MALWARE_SCANNER_ADDRESS", address)

			if err := Load().Validate(); err == nil {
				t.Fatalf("Validate accepted %q", address)
			}
		})
	}
}

func TestValidateAcceptsAHostPortScannerAddress(t *testing.T) {
	for _, address := range []string{"clamav:3310", "127.0.0.1:3310", "[::1]:3310"} {
		enableUploads(t)
		unsetAppEnv(t)
		t.Setenv("FILE_MALWARE_SCANNER_ADDRESS", address)

		cfg := Load()
		if err := cfg.Validate(); err != nil {
			t.Fatalf("Validate(%q): %v", address, err)
		}
		if cfg.MalwareScannerAddress != address {
			t.Fatalf("scanner address = %q, want %q", cfg.MalwareScannerAddress, address)
		}
	}
}

// The scan budget has to cover streaming the largest attachment the deployment
// accepts, so it defaults high and a non-positive override falls back rather
// than making every large file unscannable.
func TestScanTimeoutDefaultsAndIgnoresNonPositiveOverrides(t *testing.T) {
	t.Setenv("FILE_MALWARE_SCAN_TIMEOUT_SECONDS", "")
	if got := Load().MalwareScanTimeoutSeconds; got != defaultMalwareScanTimeoutSeconds {
		t.Fatalf("timeout = %d, want %d", got, defaultMalwareScanTimeoutSeconds)
	}
	t.Setenv("FILE_MALWARE_SCAN_TIMEOUT_SECONDS", "0")
	if got := Load().MalwareScanTimeoutSeconds; got != defaultMalwareScanTimeoutSeconds {
		t.Fatalf("timeout = %d for a zero override, want the default", got)
	}
	t.Setenv("FILE_MALWARE_SCAN_TIMEOUT_SECONDS", "45")
	if got := Load().MalwareScanTimeoutSeconds; got != 45 {
		t.Fatalf("timeout = %d, want 45", got)
	}
}

// The bus identifier ends up in an envelope the consumer validates, so a value
// it would reject is dropped here rather than producing events nothing delivers.
func TestWSInstanceIDIsSanitizedRatherThanTrusted(t *testing.T) {
	for name, value := range map[string]string{
		"a glob":     "file-*",
		"a newline":  "file\nsvc",
		"a space":    "file svc",
		"too long":   strings.Repeat("a", 65),
		"whitespace": "   ",
	} {
		t.Run(name, func(t *testing.T) {
			t.Setenv("WS_INSTANCE_ID", value)
			if got := Load().WSInstanceID; got != "" {
				t.Fatalf("WSInstanceID = %q, want it rejected", got)
			}
		})
	}
	t.Setenv("WS_INSTANCE_ID", "file-service-0")
	if got := Load().WSInstanceID; got != "file-service-0" {
		t.Fatalf("WSInstanceID = %q, want it kept", got)
	}
}

// The budget must actually apply. A value above the old hardcoded 300s is the
// case that used to be silently unreachable, so it is the one that matters.
func TestValidateAcceptsAScanTimeoutAboveTheOldFixedBudget(t *testing.T) {
	enableUploads(t)
	unsetAppEnv(t)
	t.Setenv("FILE_MALWARE_SCAN_TIMEOUT_SECONDS", "900")

	cfg := Load()
	if err := cfg.Validate(); err != nil {
		t.Fatalf("Validate: %v", err)
	}
	if cfg.MalwareScanTimeoutSeconds != 900 {
		t.Fatalf("timeout = %d, want 900 — the configuration must not be capped",
			cfg.MalwareScanTimeoutSeconds)
	}
}

// The ceiling exists to stop an overflow, not to restore the old cap: it has to
// be well above the default, and a value past it is a start-up error rather
// than a silently clamped one.
func TestValidateRejectsAScanTimeoutThatWouldOverflow(t *testing.T) {
	if maxMalwareScanTimeoutSeconds <= defaultMalwareScanTimeoutSeconds {
		t.Fatal("the ceiling must leave room above the default, or it is the old cap by another name")
	}
	enableUploads(t)
	unsetAppEnv(t)
	t.Setenv("FILE_MALWARE_SCAN_TIMEOUT_SECONDS", strconv.Itoa(maxMalwareScanTimeoutSeconds+1))

	if err := Load().Validate(); err == nil {
		t.Fatal("Validate accepted a timeout past the ceiling")
	}

	t.Setenv("FILE_MALWARE_SCAN_TIMEOUT_SECONDS", strconv.Itoa(maxMalwareScanTimeoutSeconds))
	if err := Load().Validate(); err != nil {
		t.Fatalf("Validate refused the ceiling itself: %v", err)
	}
}

// --- RF-10 link previews -------------------------------------------------

// enableLinkPreviews sets the minimum a link-preview deployment needs. It does
// not enable uploads: the two features are independent and the tests below say
// so.
func enableLinkPreviews(t *testing.T) {
	t.Helper()
	t.Setenv("FILE_LINK_PREVIEW_ENABLED", "true")
	t.Setenv("AUTH_JWT_HMAC_SECRET", testJWTSecret(t))
}

func TestLoadDefaultsLinkPreviewsToDisabled(t *testing.T) {
	cfg := Load()

	if cfg.LinkPreviewEnabled {
		t.Fatal("link previews must be off unless a deployment asks for them")
	}
	if cfg.LinkPreviewTimeoutSeconds != defaultLinkPreviewTimeoutSeconds {
		t.Fatalf("timeout: %d", cfg.LinkPreviewTimeoutSeconds)
	}
	if cfg.LinkPreviewCacheTTLSeconds != defaultLinkPreviewCacheTTLSeconds {
		t.Fatalf("cache TTL: %d", cfg.LinkPreviewCacheTTLSeconds)
	}
}

func TestLoadReadsLinkPreviewOverrides(t *testing.T) {
	t.Setenv("FILE_LINK_PREVIEW_ENABLED", "true")
	t.Setenv("FILE_LINK_PREVIEW_TIMEOUT_SECONDS", "8")
	t.Setenv("FILE_LINK_PREVIEW_CACHE_TTL_SECONDS", "60")

	cfg := Load()

	if !cfg.LinkPreviewEnabled || cfg.LinkPreviewTimeoutSeconds != 8 ||
		cfg.LinkPreviewCacheTTLSeconds != 60 {
		t.Fatalf("unexpected config %+v", cfg)
	}
}

func TestLoadFallsBackOnNonPositiveLinkPreviewValues(t *testing.T) {
	t.Setenv("FILE_LINK_PREVIEW_TIMEOUT_SECONDS", "0")
	t.Setenv("FILE_LINK_PREVIEW_CACHE_TTL_SECONDS", "-30")

	cfg := Load()

	if cfg.LinkPreviewTimeoutSeconds != defaultLinkPreviewTimeoutSeconds ||
		cfg.LinkPreviewCacheTTLSeconds != defaultLinkPreviewCacheTTLSeconds {
		t.Fatalf("unexpected config %+v", cfg)
	}
}

func TestValidateAcceptsLinkPreviewsWithoutUploads(t *testing.T) {
	enableLinkPreviews(t)

	if err := Load().Validate(); err != nil {
		t.Fatalf("link previews must run with uploads disabled: %v", err)
	}
}

func TestValidateRejectsAnInvalidLinkPreviewBoolean(t *testing.T) {
	t.Setenv("FILE_LINK_PREVIEW_ENABLED", "perhaps")

	if err := Load().Validate(); err == nil {
		t.Fatal("an unparseable FILE_LINK_PREVIEW_ENABLED must stop start-up")
	}
}

// TestValidateRequiresTokenValidationForLinkPreviews: the route is
// authenticated, so a deployment that cannot validate a token must not start
// with it enabled — an unauthenticated version would be an open fetcher.
func TestValidateRequiresTokenValidationForLinkPreviews(t *testing.T) {
	t.Setenv("FILE_LINK_PREVIEW_ENABLED", "true")
	t.Setenv("AUTH_JWT_HMAC_SECRET", "too-short")

	if err := Load().Validate(); err == nil {
		t.Fatal("link previews must not start without a usable JWT secret")
	}
}

func TestValidateRejectsUnusableLinkPreviewBudgets(t *testing.T) {
	for name, env := range map[string][2]string{
		"timeout too large": {"FILE_LINK_PREVIEW_TIMEOUT_SECONDS",
			strconv.Itoa(maxLinkPreviewTimeoutSeconds + 1)},
		"ttl too large": {"FILE_LINK_PREVIEW_CACHE_TTL_SECONDS",
			strconv.Itoa(maxLinkPreviewCacheTTLSeconds + 1)},
	} {
		t.Run(name, func(t *testing.T) {
			enableLinkPreviews(t)
			t.Setenv(env[0], env[1])

			if err := Load().Validate(); err == nil {
				t.Fatalf("%s must be refused", env[0])
			}
		})
	}
}

func TestValidateAcceptsTheLinkPreviewCeilingsThemselves(t *testing.T) {
	enableLinkPreviews(t)
	t.Setenv("FILE_LINK_PREVIEW_TIMEOUT_SECONDS", strconv.Itoa(maxLinkPreviewTimeoutSeconds))
	t.Setenv("FILE_LINK_PREVIEW_CACHE_TTL_SECONDS", strconv.Itoa(maxLinkPreviewCacheTTLSeconds))

	if err := Load().Validate(); err != nil {
		t.Fatalf("the ceilings themselves must be acceptable: %v", err)
	}
}

// TestValidateIgnoresLinkPreviewBudgetsWhileDisabled: an out-of-range value in
// a deployment that does not run the feature is not a reason to refuse to boot.
func TestValidateIgnoresLinkPreviewBudgetsWhileDisabled(t *testing.T) {
	t.Setenv("FILE_LINK_PREVIEW_TIMEOUT_SECONDS", strconv.Itoa(maxLinkPreviewTimeoutSeconds+1))

	if err := Load().Validate(); err != nil {
		t.Fatalf("a disabled feature must not block start-up: %v", err)
	}
}

// --- RF-21 link safety ---------------------------------------------------

func TestLoadDefaultsLinkSafetyToDisabled(t *testing.T) {
	cfg := Load()

	if cfg.LinkSafetyEnabled {
		t.Fatal("the safe browsing check must be off unless a deployment asks for it")
	}
	if err := cfg.Validate(); err != nil {
		t.Fatalf("a deployment that does not use it must not be held to its credentials: %v", err)
	}
}

func TestLoadReadsLinkSafetyCredentials(t *testing.T) {
	t.Setenv("FILE_LINK_SAFETY_ENABLED", "true")
	t.Setenv("FILE_LINK_SAFETY_CLOUDFLARE_ACCOUNT_ID", " acct-123 ")
	t.Setenv("FILE_LINK_SAFETY_CLOUDFLARE_API_TOKEN", " token-abc ")

	cfg := Load()

	if !cfg.LinkSafetyEnabled {
		t.Fatal("FILE_LINK_SAFETY_ENABLED was not read")
	}
	if cfg.LinkSafetyCloudflareAccount != "acct-123" || cfg.LinkSafetyCloudflareToken != "token-abc" {
		t.Fatalf("credentials: %q / %q", cfg.LinkSafetyCloudflareAccount, cfg.LinkSafetyCloudflareToken)
	}
}

// An enabled check that cannot run is a control that silently stops existing.
// Start-up refuses rather than booting into it.
func TestValidateRefusesLinkSafetyWithoutCredentials(t *testing.T) {
	cases := map[string]struct{ account, token string }{
		"no account": {"", "token-abc"},
		"no token":   {"acct-123", ""},
		"neither":    {"", ""},
	}
	for name, testCase := range cases {
		t.Run(name, func(t *testing.T) {
			t.Setenv("FILE_LINK_SAFETY_ENABLED", "true")
			t.Setenv("FILE_LINK_SAFETY_CLOUDFLARE_ACCOUNT_ID", testCase.account)
			t.Setenv("FILE_LINK_SAFETY_CLOUDFLARE_API_TOKEN", testCase.token)

			err := Load().Validate()
			if err == nil {
				t.Fatal("an enabled check without credentials must stop start-up")
			}
			// The variable is named; the value never is.
			if testCase.token != "" && strings.Contains(err.Error(), testCase.token) {
				t.Fatalf("the error repeated the token: %v", err)
			}
		})
	}
}

func TestValidateRejectsUnparseableLinkSafetyFlag(t *testing.T) {
	t.Setenv("FILE_LINK_SAFETY_ENABLED", "perhaps")

	if err := Load().Validate(); err == nil {
		t.Fatal("an unparseable FILE_LINK_SAFETY_ENABLED must stop start-up")
	}
}

// The check is validated even with previews off, so the mistake surfaces when
// it is made rather than when previews are later enabled.
func TestLinkSafetyIsValidatedIndependentlyOfPreviews(t *testing.T) {
	t.Setenv("FILE_LINK_SAFETY_ENABLED", "true")

	if err := Load().Validate(); err == nil {
		t.Fatal("expected the missing credentials to be refused with previews disabled")
	}
}

func enableLinkSafety(t *testing.T) {
	t.Helper()
	t.Setenv("FILE_LINK_SAFETY_ENABLED", "true")
	t.Setenv("FILE_LINK_SAFETY_CLOUDFLARE_ACCOUNT_ID", "acct-123")
	t.Setenv("FILE_LINK_SAFETY_CLOUDFLARE_API_TOKEN", "token-abc")
}

func TestValidateAcceptsTheDefaultLinkSafetyCapacity(t *testing.T) {
	enableLinkSafety(t)
	if err := Load().Validate(); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestValidateRejectsNegativeLinkSafetyCapacityValues(t *testing.T) {
	for _, env := range []string{
		"FILES_LINK_SAFETY_NEW_URL_BUDGET",
		"FILES_LINK_SAFETY_MAX_PENDING_JOBS",
		"FILES_LINK_SAFETY_PROVIDER_SUBMIT_LIMIT",
	} {
		t.Run(env, func(t *testing.T) {
			enableLinkSafety(t)
			t.Setenv(env, "-1")
			assertValidationError(t, Load(), env)
		})
	}
}

func TestValidateRejectsAZeroWindowWhenItsLimitIsEnabled(t *testing.T) {
	tests := []struct {
		windowEnv string
	}{
		{"FILES_LINK_SAFETY_BUDGET_WINDOW_SECONDS"},
		{"FILES_LINK_SAFETY_PROVIDER_SUBMIT_WINDOW_SECONDS"},
	}
	for _, tt := range tests {
		t.Run(tt.windowEnv, func(t *testing.T) {
			enableLinkSafety(t)
			t.Setenv(tt.windowEnv, "0")
			assertValidationError(t, Load(), tt.windowEnv)
		})
	}
}

func TestValidateRejectsANonPositiveSubmitUncertainTimeout(t *testing.T) {
	enableLinkSafety(t)
	t.Setenv("FILES_LINK_SAFETY_SUBMIT_UNCERTAIN_TIMEOUT_SECONDS", "0")
	assertValidationError(t, Load(), "FILES_LINK_SAFETY_SUBMIT_UNCERTAIN_TIMEOUT_SECONDS")
}

func TestValidateRejectsAnUnusablePerUserUploadCap(t *testing.T) {
	t.Run("zero", func(t *testing.T) {
		enableUploads(t)
		t.Setenv("FILE_UPLOAD_MAX_CONCURRENT_PER_USER", "0")
		assertValidationError(t, Load(), "FILE_UPLOAD_MAX_CONCURRENT_PER_USER")
	})
	t.Run("exceeds the cluster cap", func(t *testing.T) {
		enableUploads(t)
		t.Setenv("FILE_UPLOAD_MAX_CONCURRENT", "4")
		t.Setenv("FILE_UPLOAD_MAX_CONCURRENT_PER_USER", "5")
		assertValidationError(t, Load(), "FILE_UPLOAD_MAX_CONCURRENT_PER_USER")
	})
}

// The same structural guarantee in file-service: no setting can make an
// uncertain submission be sent again, because no field exists to carry the
// policy. See the chat-service config test for the reasoning.
func TestNoConfigurationCanEnableAnUncertainResubmit(t *testing.T) {
	t.Setenv("FILES_LINK_SAFETY_MAX_UNCERTAIN_RESUBMITS", "5")

	cfg := Load()
	for _, name := range []string{
		"LinkSafetyMaxUncertainResubmits",
		"LinkSafetyUncertainResubmits",
		"LinkSafetyAllowUncertainResubmit",
	} {
		if _, exists := reflect.TypeOf(cfg).FieldByName(name); exists {
			t.Fatalf("Config carries %q — an uncertain submission must not be configurable", name)
		}
	}
	if cfg.LinkSafetySubmitUncertainTimeoutSeconds <= 0 {
		t.Fatalf("the staleness threshold is unset: %d", cfg.LinkSafetySubmitUncertainTimeoutSeconds)
	}
}

func TestSignatureAgeHasNoApprovedDefault(t *testing.T) {
	for raw, want := range map[string]int{"": 0, "7200": 7200, "0": -1, "-1": -1, "bad": -1, "31536001": -1} {
		t.Run(raw, func(t *testing.T) {
			t.Setenv("FILE_MALWARE_SIGNATURE_MAX_AGE_SECONDS", raw)
			if got := signatureMaxAge(); got != want {
				t.Fatalf("age=%d want=%d", got, want)
			}
			cfg := Config{MalwareSignatureMaxAgeSeconds: signatureMaxAge(), MalwareScanRequired: true}
			if (cfg.validateScanPolicy() == nil) != (want >= 0) {
				t.Fatal("malformed policy silently disabled gate")
			}
		})
	}
}

func TestScanConcurrencyFailsClosed(t *testing.T) {
	for _, raw := range []string{"0", "00", "-1", "5", "garbage", "", "999999999999999999999999"} {
		t.Run(raw, func(t *testing.T) {
			enableUploads(t)
			t.Setenv("FILE_MALWARE_SCAN_CONCURRENCY", raw)
			c := Load()
			if c.Validate() == nil {
				t.Fatalf("invalid concurrency %q accepted", raw)
			}
		})
	}
}

func TestScanConcurrencyReservesPoolCapacity(t *testing.T) {
	enableUploads(t)
	t.Setenv("FILE_MALWARE_SCAN_CONCURRENCY", "4")
	t.Setenv("FILE_DB_MAX_CONNECTIONS", strconv.Itoa(defaultUploadMaxConcurrent+dbConnectionHeadroom+2))
	if Load().Validate() == nil {
		t.Fatal("scan slots exhausted pool headroom")
	}
	t.Setenv("FILE_DB_MAX_CONNECTIONS", strconv.Itoa(defaultUploadMaxConcurrent+dbConnectionHeadroom+3))
	if err := Load().Validate(); err != nil {
		t.Fatal(err)
	}
}

func TestLoadGuardianIdentity(t *testing.T) {
	t.Setenv("FILE_MALWARE_GUARDIAN_TLS_DIR", "/test/guardian-identity")
	t.Setenv("FILE_MALWARE_GUARDIAN_TLS_PEER_DNS", "guardian.test")
	cfg := Load()
	if cfg.MalwareGuardianIdentity.Directory != "/test/guardian-identity" ||
		cfg.MalwareGuardianIdentity.PeerDNS != "guardian.test" {
		t.Fatal("Guardian identity configuration was not loaded")
	}
}

func TestReceiptConfigurationFailsClosed(t *testing.T) {
	for _, test := range []struct {
		flag, mode  string
		scan, valid bool
	}{
		{"typo", "api", true, false},
		{"true", "api", true, true},
		{"true", "scan-worker", true, true},
		{"true", "combined", true, false},
		{"true", "preview-worker", true, false},
		{"true", "api", false, false},
	} {
		t.Run(test.flag+"/"+test.mode+"/"+strconv.FormatBool(test.scan), func(t *testing.T) {
			t.Setenv("FILE_MALWARE_SCAN_RECEIPTS_REQUIRED", test.flag)
			cfg := Load()
			cfg.BootMode = test.mode
			cfg.MalwareScanRequired = test.scan
			if valid := cfg.validateScanPolicy() == nil; valid != test.valid {
				t.Fatalf("scan receipt policy valid=%v, want %v", valid, test.valid)
			}
		})
	}
}

func TestProtectedFilerRequiresAnExplicitTLSIdentity(t *testing.T) {
	for _, tc := range []struct {
		name, authDir, url, serverName, caFile string
		valid                                  bool
	}{
		{"complete protected identity", "/filer-auth", "https://seaweedfs.nchat-dev.svc:8888", "seaweedfs.nchat-dev.k3s.nic-labs.com", "/filer-trust/ca.crt", true},
		{"unprotected legacy filer", "", "http://seaweedfs:8888", "", "", true},
		{"protected without server name", "/filer-auth", "https://seaweedfs.nchat-dev.svc:8888", "", "/filer-trust/ca.crt", false},
		{"protected without CA bundle", "/filer-auth", "https://seaweedfs.nchat-dev.svc:8888", "seaweedfs.nchat-dev.k3s.nic-labs.com", "", false},
		{"protected over cleartext", "/filer-auth", "http://seaweedfs:8888", "seaweedfs.nchat-dev.k3s.nic-labs.com", "/filer-trust/ca.crt", false},
		{"server name without protected HTTPS", "", "http://seaweedfs:8888", "seaweedfs.nchat-dev.k3s.nic-labs.com", "", false},
		{"server name with HTTPS but no JWT mount", "", "https://seaweedfs.nchat-dev.svc:8888", "seaweedfs.nchat-dev.k3s.nic-labs.com", "/filer-trust/ca.crt", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			enableUploads(t)
			t.Setenv("SEAWEEDFS_FILER_AUTH_DIR", tc.authDir)
			t.Setenv("SEAWEEDFS_FILER_URL", tc.url)
			t.Setenv("SEAWEEDFS_FILER_TLS_SERVER_NAME", "  "+tc.serverName+" ")
			t.Setenv("SSL_CERT_FILE", tc.caFile)
			cfg := Load()
			if cfg.SeaweedFSFilerTLSServerName != tc.serverName || cfg.SeaweedFSFilerCAFile != tc.caFile {
				t.Fatal("Filer TLS identity was not loaded from the operator environment")
			}
			if err := cfg.Validate(); (err == nil) != tc.valid {
				t.Fatalf("Validate() = %v, want valid=%v", err, tc.valid)
			}
		})
	}
}

func TestFilerTLSIdentityCoversReceiptModeAndUnparseableURLs(t *testing.T) {
	receipts := Config{MalwareScanReceipts: true, SeaweedFSFilerURL: "https://seaweedfs.nchat-dev.svc:8888"}
	if receipts.validateFilerTLS() == nil {
		t.Fatal("scan receipts accepted a Filer without a TLS identity")
	}
	broken := Config{SeaweedFSFilerAuthDir: "/filer-auth", SeaweedFSFilerURL: "https://[::1",
		SeaweedFSFilerTLSServerName: "seaweedfs.nchat-dev.k3s.nic-labs.com", SeaweedFSFilerCAFile: "/filer-trust/ca.crt"}
	if broken.validateFilerTLS() == nil {
		t.Fatal("unparseable protected Filer URL accepted")
	}
}
