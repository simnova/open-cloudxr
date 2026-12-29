package main

import (
	"bytes"
	"context"
	"crypto/x509"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/simnova/open-cloudxr/internal/assetcache"
	"github.com/simnova/open-cloudxr/internal/encoder"
	"github.com/simnova/open-cloudxr/internal/transport"
	"github.com/simnova/open-cloudxr/internal/urlbridge"
)

// Doctor status values rendered as [PASS]/[WARN]/[FAIL].
const (
	doctorPass = "PASS"
	doctorWarn = "WARN"
	doctorFail = "FAIL"
)

// doctorCheck is one checklist row.
type doctorCheck struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Status string `json:"status"` // PASS | WARN | FAIL
	Detail string `json:"detail"`
	// AssetCache carries the structured asset-cache status; set only on
	// the asset-cache row (omitted for every other check).
	AssetCache *assetCacheStatus `json:"asset_cache,omitempty"`
}

// assetCacheStatus is the structured asset-cache readiness/integrity
// summary reported by the asset-cache doctor check, both inside its
// checklist row and at the top level of the JSON report.
type assetCacheStatus struct {
	Dir               string `json:"dir"`
	Exists            bool   `json:"exists"`
	Writable          bool   `json:"writable"`
	EntryCount        int64  `json:"entry_count"`
	TotalBytes        int64  `json:"total_bytes"`
	OrphanedTempFiles int64  `json:"orphaned_temp_files"`
	// ActiveTempFiles counts *.tmp/*.part files that a running download
	// still owns (locked, or lock state unprovable). They are excluded
	// from OrphanedTempFiles: a live download is not a leftover, and
	// telling the operator it is safe to remove would break the download.
	ActiveTempFiles int64  `json:"active_temp_files"`
	CorruptIndexes  int64  `json:"corrupt_indexes"`
	CorruptEntries  int64  `json:"corrupt_entries"`
	Remediation     string `json:"remediation,omitempty"`

	// scanProblem is the first corrupt/walk problem found by
	// scanAssetCacheRoot, folded into the human detail (not JSON).
	scanProblem string
}

// doctorReport is the machine-readable `doctor --json` payload.
type doctorReport struct {
	Version   string        `json:"version"`
	OS        string        `json:"os"`
	Arch      string        `json:"arch"`
	Overall   string        `json:"overall"`
	ElapsedMs float64       `json:"elapsed_ms"`
	Checks    []doctorCheck `json:"checks"`
	// AssetCache mirrors the asset-cache check's structured status.
	AssetCache *assetCacheStatus `json:"asset_cache,omitempty"`
}

// doctorOptions tunes the probe. Production TLS/auth flags (--cert/--key/
// --token/--token-file) are inspected but never echoed into the report.
type doctorOptions struct {
	HTTPAddr           string
	WTAddr             string
	AdvertiseIP        string // resolved --advertise-ip flag value (runDoctor defaults it from env); "" = auto-discovery, no env fallback
	ChromeBin          string
	CertFile           string
	KeyFile            string
	Token              string
	TokenOrigin        tokenOrigin // where Token came from (flag/file/env)
	TokenFileMode      os.FileMode
	TokenFileModeKnown bool
	MetricsToken       string
	MetricsTokenOrigin tokenOrigin // flag/env only (metrics token has no --token-file)
	AssetCacheDir      string      // resolved --asset-cache-dir flag value; "" = env/default (see resolveAssetCacheRoot)
	ProbeTimeout       time.Duration
	ADBTimeout         time.Duration
}

func runDoctor(args []string) error {
	fs := flag.NewFlagSet("doctor", flag.ContinueOnError)
	asJSON := fs.Bool("json", false, "Emit machine-readable JSON report")
	httpAddr := fs.String("http", ":8080", "TCP address to probe for the embedded viewer")
	wtAddr := fs.String("wt", ":4433", "UDP address to probe for WebTransport")
	advertiseIP := fs.String("advertise-ip", os.Getenv(transport.AdvertiseIPEnv), "IP serve would advertise in the pairing URL/QR (default: "+transport.AdvertiseIPEnv+" env)")
	chromeBin := fs.String("chrome-bin", "", "Explicit Chrome/Chromium binary for --url mode")
	certFile := fs.String("cert", "", "CA-signed TLS certificate PEM to validate (requires --key)")
	keyFile := fs.String("key", "", "CA-signed TLS private key PEM to validate (requires --cert)")
	token := fs.String("token", "", "Shared-secret auth token (prefer --token-file or OPENCLOUDXR_TOKEN)")
	tokenFile := fs.String("token-file", "", "Read the shared-secret auth token from <path> (should be chmod 600)")
	metricsToken := fs.String("metrics-token", "", "Optional read-only token for /api/metrics (prefer OPENCLOUDXR_METRICS_TOKEN over flag)")
	assetCacheDir := fs.String("asset-cache-dir", "", "Persistent asset cache root to inspect (default: "+assetcache.EnvCacheDir+" env or user cache dir, as in prefetch)")
	if err := fs.Parse(args); err != nil {
		return err
	}

	// Lenient resolution: a permissive token-file mode or a short CLI token is
	// a doctor WARN, never a hard failure that hides the rest of the report.
	sessionToken, tokOrigin, tokenMode, tokenModeKnown, tokenErr := inspectSessionToken(*token, *tokenFile)
	if tokenErr != nil {
		return tokenErr
	}
	metricsTok, metricsOrigin := inspectMetricsToken(*metricsToken)

	rep := collectDoctorReport(doctorOptions{
		HTTPAddr:           *httpAddr,
		WTAddr:             *wtAddr,
		AdvertiseIP:        *advertiseIP,
		ChromeBin:          *chromeBin,
		CertFile:           *certFile,
		KeyFile:            *keyFile,
		Token:              sessionToken,
		TokenOrigin:        tokOrigin,
		TokenFileMode:      tokenMode,
		TokenFileModeKnown: tokenModeKnown,
		MetricsToken:       metricsTok,
		MetricsTokenOrigin: metricsOrigin,
		AssetCacheDir:      *assetCacheDir,
		ProbeTimeout:       6000 * time.Millisecond,
		ADBTimeout:         800 * time.Millisecond,
	})

	if *asJSON {
		b, err := json.MarshalIndent(rep, "", "  ")
		if err != nil {
			return err
		}
		fmt.Println(string(b))
	} else {
		fmt.Print(formatDoctorHuman(rep))
	}

	if rep.Overall == doctorFail {
		return errors.New("doctor: one or more required checks failed")
	}
	return nil
}

// collectDoctorReport runs all checks concurrently. Every check except the
// VideoToolbox topology arm finishes in <300 ms; the hardware arm is bounded
// by opts.ProbeTimeout (full ProbeHardware needs ~4-5 s: 90-frame solo+dual
// bursts for both llrc and plain arms, see ProbeTopology kFrames=90).
func collectDoctorReport(opts doctorOptions) doctorReport {
	start := time.Now()
	if opts.ProbeTimeout <= 0 {
		opts.ProbeTimeout = 6000 * time.Millisecond
	}
	if opts.ADBTimeout <= 0 {
		opts.ADBTimeout = 800 * time.Millisecond
	}

	checks := make([]doctorCheck, 11)
	var wg sync.WaitGroup
	wg.Add(11)
	go func() { defer wg.Done(); checks[0] = checkHardware(opts.ProbeTimeout) }()
	go func() {
		defer wg.Done()
		advertised, advErr := advertisedIPForDoctor(opts.AdvertiseIP)
		if advErr != nil {
			checks[1] = doctorCheck{ID: "lan", Name: "LAN discovery", Status: doctorWarn,
				Detail: fmt.Sprintf("invalid --advertise-ip: %v (serve would fail fast on this value; fix it or clear --advertise-ip to auto-discover)", advErr)}
			return
		}
		checks[1] = checkLANEndpoints(transport.DiscoverLANEndpoints(), advertised)
	}()
	go func() { defer wg.Done(); checks[2] = checkPortBind("tcp", opts.HTTPAddr) }()
	go func() { defer wg.Done(); checks[3] = checkPortBind("udp", opts.WTAddr) }()
	go func() { defer wg.Done(); checks[4] = checkChrome(opts.ChromeBin) }()
	go func() { defer wg.Done(); checks[5] = checkMacOSVersion() }()
	go func() { defer wg.Done(); checks[6] = checkADB(opts.ADBTimeout) }()
	go func() { defer wg.Done(); checks[7] = checkTLS(opts) }()
	go func() { defer wg.Done(); checks[8] = checkAuth(opts) }()
	go func() { defer wg.Done(); checks[9] = checkMetricsAuth(opts) }()
	go func() { defer wg.Done(); checks[10] = checkAssetCache(opts.AssetCacheDir) }()
	wg.Wait()

	return doctorReport{
		Version:    version,
		OS:         runtime.GOOS + "/" + runtime.GOARCH,
		Arch:       runtime.GOARCH,
		Overall:    doctorOverall(checks),
		ElapsedMs:  float64(time.Since(start).Microseconds()) / 1000.0,
		Checks:     checks,
		AssetCache: checks[10].AssetCache,
	}
}

// checkHardware probes Metal + dual hevc.rtvc + thermal via encoder.ProbeHardware.
func checkHardware(timeout time.Duration) doctorCheck {
	if runtime.GOOS != "darwin" {
		return doctorCheck{ID: "hardware", Name: "Hardware encoder",
			Status: doctorWarn, Detail: fmt.Sprintf("%s/%s: native Metal + VideoToolbox requires macOS Apple Silicon (--url mode still works)", runtime.GOOS, runtime.GOARCH)}
	}
	type res struct {
		prof *encoder.CapabilityProfile
		err  error
	}
	ch := make(chan res, 1)
	go func() {
		prof, _, err := encoder.ProbeHardware()
		ch <- res{prof: prof, err: err}
	}()
	select {
	case r := <-ch:
		if r.err != nil || r.prof == nil {
			return doctorCheck{ID: "hardware", Name: "Hardware encoder",
				Status: doctorFail, Detail: fmt.Sprintf("ProbeHardware failed: %v", r.err)}
		}
		p := r.prof
		if !p.HEVC1792.Available {
			return doctorCheck{ID: "hardware", Name: "Hardware encoder",
				Status: doctorFail, Detail: fmt.Sprintf("hevc 1792x1792 unavailable (createStatus=%d, topology=%s)", p.HEVC1792.CreateStatus, p.Topology.Verdict)}
		}
		dual := p.Topology.LLRC.Verdict != "" && p.Topology.LLRC.Verdict != "solo-fallback"
		detail := fmt.Sprintf("%s, hevc.rtvc dual-eye %s (solo p50 %.2f ms, dual %.2f/%.2f ms), thermal %s",
			p.Device.BrandString, p.Topology.Verdict,
			p.Topology.LLRC.SoloP50Ms, p.Topology.LLRC.DualS1P50Ms, p.Topology.LLRC.DualS2P50Ms,
			p.Thermal.StateName)
		if p.Thermal.State >= 2 {
			return doctorCheck{ID: "hardware", Name: "Hardware encoder", Status: doctorWarn, Detail: detail + " (thermally throttled)"}
		}
		if !dual {
			return doctorCheck{ID: "hardware", Name: "Hardware encoder", Status: doctorWarn, Detail: detail + " (no dual-engine speedup)"}
		}
		return doctorCheck{ID: "hardware", Name: "Hardware encoder", Status: doctorPass, Detail: detail}
	case <-time.After(timeout):
		return doctorCheck{ID: "hardware", Name: "Hardware encoder",
			Status: doctorWarn, Detail: fmt.Sprintf("probe timed out after %s (thermals or background GPU load?)", timeout)}
	}
}

// checkLAN lists active non-loopback IPv4 interfaces.
func checkLAN() doctorCheck {
	advertised, _ := transport.AdvertisedIPFromEnv()
	return checkLANEndpoints(transport.DiscoverLANEndpoints(), advertised)
}

// advertisedIPForDoctor resolves the pinned advertise IP for the LAN
// check from the already-resolved --advertise-ip flag value. runDoctor
// seeds that flag's default from OPENCLOUDXR_ADVERTISE_IP, so a valid env
// pin still arrives here as raw when the flag is not passed. An explicit
// --advertise-ip="" arrives as "" and is respected (auto-discovery, no
// env fallback), and an explicit invalid value is an error rather than a
// silent fall-through to the env var: the caller surfaces it as a WARN
// diagnostic (doctor stays lenient; serve fails fast on such values).
func advertisedIPForDoctor(raw string) (net.IP, error) {
	return transport.ParseAdvertiseIP(raw)
}

// checkLANEndpoints grades a discovered endpoint set. Endpoints are ranked
// (transport.RankLANEndpoints, with advertised pinned first when set), then:
//
//   - no endpoints: WARN (Quest pairing needs Wi-Fi)
//   - one non-virtual endpoint: PASS, listing the primary (with pinned
//     detail when the primary is pinned)
//   - multiple endpoints and/or a virtual primary: WARN even when pinned
//     (pinned detail is retained), listing primary/alternates and
//     suggesting --advertise-ip <primaryIP> so the operator pins the
//     address the Quest must reach (and the QR encodes)
func checkLANEndpoints(eps []transport.LANEndpoint, advertised net.IP) doctorCheck {
	if len(eps) == 0 && advertised == nil {
		return doctorCheck{ID: "lan", Name: "LAN discovery",
			Status: doctorWarn, Detail: "no non-loopback IPv4 interface found (Quest 3 pairing needs Wi-Fi)"}
	}
	ranked := transport.PrioritizeAdvertisedEndpoint(eps, advertised)
	if len(ranked) == 0 {
		return doctorCheck{ID: "lan", Name: "LAN discovery",
			Status: doctorWarn, Detail: "no non-loopback IPv4 interface found (Quest 3 pairing needs Wi-Fi)"}
	}
	formatEP := func(ep transport.LANEndpoint) string {
		if ep.Interface != "" {
			return ep.IP.String() + " (" + ep.Interface + ")"
		}
		return ep.IP.String()
	}
	primary := ranked[0]
	altStr := "none"
	if len(ranked) > 1 {
		alts := make([]string, 0, len(ranked)-1)
		for _, ep := range ranked[1:] {
			alts = append(alts, formatEP(ep))
		}
		altStr = strings.Join(alts, ", ")
	}
	pinned := advertised != nil && primary.IP.Equal(advertised)
	virtualPrimary := transport.IsLikelyVirtualInterface(primary.Interface)

	if pinned && len(ranked) == 1 && !virtualPrimary {
		return doctorCheck{ID: "lan", Name: "LAN discovery", Status: doctorPass,
			Detail: fmt.Sprintf("primary: %s; pinned via --advertise-ip/%s; alternates: %s",
				formatEP(primary), transport.AdvertiseIPEnv, altStr)}
	}
	if len(ranked) == 1 && !virtualPrimary {
		return doctorCheck{ID: "lan", Name: "LAN discovery", Status: doctorPass,
			Detail: fmt.Sprintf("primary: %s; reachable via %s", formatEP(primary), formatEP(primary))}
	}
	var b strings.Builder
	fmt.Fprintf(&b, "primary: %s; ", formatEP(primary))
	if pinned {
		fmt.Fprintf(&b, "pinned via --advertise-ip/%s; ", transport.AdvertiseIPEnv)
	}
	fmt.Fprintf(&b, "alternates: %s; ", altStr)
	if len(ranked) > 1 {
		b.WriteString("multiple LAN endpoints; ")
	}
	if virtualPrimary {
		b.WriteString("virtual primary interface may be unreachable from the Quest; ")
	}
	fmt.Fprintf(&b, "pin the LAN address with --advertise-ip %s", primary.IP.String())
	return doctorCheck{ID: "lan", Name: "LAN discovery", Status: doctorWarn, Detail: b.String()}
}

// checkTLS validates the production TLS mode: CA-signed --cert/--key when
// supplied, otherwise the ephemeral ECDSA pin mode. It never prints key material.
func checkTLS(opts doctorOptions) doctorCheck {
	const id, name = "tls", "TLS certificate"
	if opts.CertFile == "" && opts.KeyFile == "" {
		return doctorCheck{ID: id, Name: name, Status: doctorPass,
			Detail: "ephemeral 7-day ECDSA P-256 pin mode (within Chromium's 14-day WebTransport pin limit)"}
	}
	if opts.CertFile == "" || opts.KeyFile == "" {
		return doctorCheck{ID: id, Name: name, Status: doctorFail,
			Detail: "--cert and --key must be set together"}
	}
	cert, err := transport.LoadCertFile(opts.CertFile, opts.KeyFile)
	if err != nil {
		return doctorCheck{ID: id, Name: name, Status: doctorFail, Detail: err.Error()}
	}
	leaf := cert.TLSCert.Leaf
	if leaf == nil {
		return doctorCheck{ID: id, Name: name, Status: doctorFail,
			Detail: "certificate loaded without a parsed leaf"}
	}

	now := time.Now()
	if now.After(leaf.NotAfter) {
		return doctorCheck{ID: id, Name: name, Status: doctorFail,
			Detail: fmt.Sprintf("certificate expired %s (%s ago)", leaf.NotAfter.Format(time.RFC3339), now.Sub(leaf.NotAfter).Round(time.Second))}
	}
	if now.Before(leaf.NotBefore) {
		return doctorCheck{ID: id, Name: name, Status: doctorFail,
			Detail: fmt.Sprintf("certificate not valid before %s", leaf.NotBefore.Format(time.RFC3339))}
	}

	sans := formatCertSANs(leaf)
	// Advertised-IP SAN coverage: when serve will advertise an IP in the
	// pairing URL/QR, the leaf must carry that IP as a SAN or the Quest
	// browser rejects the connection. A missing explicit --advertise-ip
	// (flag value, already env-defaulted by runDoctor) is a FAIL; a
	// missing auto-discovered top LAN IP is only a WARN -- even when DNS
	// SANs are present, since a DNS SAN cannot validate an IP-literal URL
	// (see certAdvertiseCoverage).
	effectiveIP, explicit := effectiveAdvertiseIPForCert(opts.AdvertiseIP)
	explicitCovered := explicit && effectiveIP != nil && certHasIP(leaf.IPAddresses, effectiveIP)
	// Accumulate warnings instead of returning on the first one: a cert
	// that is both missing a needed IP SAN and expiring within 7 days
	// must surface both problems (the expires-within-7-days warning used
	// to be suppressed by the SAN coverage early return). Status keeps
	// the worst severity seen (FAIL for an explicit missing SAN).
	var warnings []string
	status := doctorPass
	addWarning := func(warnStatus, detail string) {
		warnings = append(warnings, detail)
		if warnStatus == doctorFail {
			status = doctorFail
		} else if warnStatus == doctorWarn && status != doctorFail {
			status = doctorWarn
		}
	}
	coverageApplied := false
	if effectiveIP != nil {
		if coverage, applies := certAdvertiseCoverage(leaf, effectiveIP, explicit); applies {
			coverageApplied = true
			addWarning(coverage.Status, coverage.Detail)
		}
	}
	if !coverageApplied {
		if len(leaf.DNSNames) == 0 && len(leaf.IPAddresses) == 0 {
			addWarning(doctorWarn, "certificate has no SAN entries (browsers reject CN-only certificates); add a DNS or IP SAN")
		} else if len(leaf.DNSNames) == 0 && !explicitCovered && !matchesLANIP(leaf.IPAddresses) {
			addWarning(doctorWarn, fmt.Sprintf("no DNS SAN and no IP SAN matches this host's LAN addresses (%s); Quest 3 will reject https://<mac-ip>", sans))
		}
	}
	if remaining := time.Until(leaf.NotAfter); remaining < 7*24*time.Hour {
		addWarning(doctorWarn, fmt.Sprintf("certificate expires in %s (renew within 7 days); %s", remaining.Round(time.Hour), sans))
	}
	if len(warnings) > 0 {
		return doctorCheck{ID: id, Name: name, Status: status,
			Detail: strings.Join(warnings, "; ")}
	}
	return doctorCheck{ID: id, Name: name, Status: doctorPass,
		Detail: fmt.Sprintf("CA-signed certificate valid until %s (%s)", leaf.NotAfter.Format(time.RFC3339), sans)}
}

// checkAuth recommends --token for CA-trusted HTTPS. In ephemeral pin mode the
// SHA-256 pin already scopes the connection to this server, so it passes.
// It warns when the secret is weak or was supplied in a way that leaks it
// (--token is visible in `ps`/shell history; a token file must be private).
func checkAuth(opts doctorOptions) doctorCheck {
	const id, name = "auth", "Auth token"
	caMode := opts.CertFile != "" || opts.KeyFile != ""
	tok := strings.TrimSpace(opts.Token)
	if tok == "" {
		if !caMode {
			return doctorCheck{ID: id, Name: name, Status: doctorPass,
				Detail: "not required in ephemeral pin mode (--token optional; enables constant-time shared-secret auth)"}
		}
		return doctorCheck{ID: id, Name: name, Status: doctorWarn,
			Detail: "CA-trusted HTTPS without --token: any page on this network can open a WebTransport session; set --token-file <0600 path> (or --token / OPENCLOUDXR_TOKEN) for constant-time auth on /q72b and /api/*"}
	}

	var warnings []string
	if len(tok) < minSessionTokenBytes {
		warnings = append(warnings, fmt.Sprintf("session token is only %d bytes; use at least %d random bytes", len(tok), minSessionTokenBytes))
	}
	if opts.TokenOrigin == tokenOriginFlag {
		warnings = append(warnings, "--token is visible in `ps` and shell history; prefer --token-file <0600 path> or OPENCLOUDXR_TOKEN")
	}
	if opts.TokenFileModeKnown && tokenFileTooPermissive(opts.TokenFileMode) {
		warnings = append(warnings, fmt.Sprintf("token file is group/world accessible (mode %04o); chmod 600 it", opts.TokenFileMode))
	}
	if len(warnings) > 0 {
		return doctorCheck{ID: id, Name: name, Status: doctorWarn,
			Detail: strings.Join(warnings, "; ")}
	}
	return doctorCheck{ID: id, Name: name, Status: doctorPass,
		Detail: "constant-time shared-secret auth enabled (X-OpenCloudXR-Token / Bearer / ?token=)"}
}

// checkMetricsAuth reports read-only /api/metrics token configuration.
// A metrics token is optional; when unset, /api/metrics falls back to the
// session-token policy. When set, it must be strong, not passed via the
// CLI flag (visible in process listings), and distinct from the session
// token so the read-only/session boundary is preserved. Token values are
// never included in details.
func checkMetricsAuth(opts doctorOptions) doctorCheck {
	const id, name = "metrics-auth", "Metrics token"
	tok := strings.TrimSpace(opts.MetricsToken)
	if tok == "" {
		return doctorCheck{ID: id, Name: name, Status: doctorPass,
			Detail: "no metrics token configured (/api/metrics falls back to session-token policy; set OPENCLOUDXR_METRICS_TOKEN or --metrics-token for a read-only token)"}
	}

	var warnings []string
	if len(tok) < minSessionTokenBytes {
		warnings = append(warnings, fmt.Sprintf("metrics token is only %d bytes; use at least %d random bytes", len(tok), minSessionTokenBytes))
	}
	if opts.MetricsTokenOrigin == tokenOriginFlag {
		warnings = append(warnings, "--metrics-token is visible in `ps` and shell history; prefer OPENCLOUDXR_METRICS_TOKEN")
	}
	if sessionTok := strings.TrimSpace(opts.Token); sessionTok != "" && tok == sessionTok {
		warnings = append(warnings, "metrics token matches session token (collapses read-only/session boundary); use a distinct read-only token")
	}
	if len(warnings) > 0 {
		return doctorCheck{ID: id, Name: name, Status: doctorWarn,
			Detail: strings.Join(warnings, "; ")}
	}
	return doctorCheck{ID: id, Name: name, Status: doctorPass,
		Detail: "read-only /api/metrics token configured via " + authSourceLabel(opts.MetricsTokenOrigin) + " (constant-time auth)"}
}

// formatCertSANs renders DNS and IP SANs for the doctor detail line.
func formatCertSANs(leaf *x509.Certificate) string {
	var parts []string
	if len(leaf.DNSNames) > 0 {
		parts = append(parts, "DNS: "+strings.Join(leaf.DNSNames, ", "))
	}
	if len(leaf.IPAddresses) > 0 {
		ips := make([]string, len(leaf.IPAddresses))
		for i, ip := range leaf.IPAddresses {
			ips[i] = ip.String()
		}
		parts = append(parts, "IP: "+strings.Join(ips, ", "))
	}
	if len(parts) == 0 {
		return "no SANs"
	}
	return strings.Join(parts, "; ")
}

// effectiveAdvertiseIPForCert resolves the IP whose SAN coverage
// checkTLS grades: the explicit --advertise-ip value when set (runDoctor
// already defaults that flag from OPENCLOUDXR_ADVERTISE_IP, so an env pin
// arrives here as explicit), otherwise the top-ranked auto-discovered LAN
// endpoint -- the address serve would advertise first. An invalid
// explicit value yields (nil, true): coverage is skipped here because
// the LAN check already surfaces it as a WARN diagnostic.
func effectiveAdvertiseIPForCert(raw string) (ip net.IP, explicit bool) {
	if strings.TrimSpace(raw) != "" {
		parsed, err := transport.ParseAdvertiseIP(raw)
		if err != nil {
			return nil, true
		}
		return parsed, true
	}
	ranked := transport.RankLANEndpoints(transport.DiscoverLANEndpoints())
	if len(ranked) == 0 {
		return nil, false
	}
	return ranked[0].IP, false
}

// certHasIP reports whether any IP SAN equals want.
func certHasIP(sanIPs []net.IP, want net.IP) bool {
	for _, san := range sanIPs {
		if san.Equal(want) {
			return true
		}
	}
	return false
}

// certAdvertiseCoverage grades leaf IP SAN coverage of the effective
// advertised IP, returning (check, true) only when coverage is missing
// and gradeable:
//
//   - explicit --advertise-ip missing from the IP SANs: FAIL, whatever
//     DNS SANs the leaf also carries -- the operator pinned this exact
//     address as the pairing host and the browser verifies IP SANs for
//     IP-literal URLs.
//   - auto-discovered top LAN IP missing: WARN, even when the leaf
//     carries DNS SANs -- a DNS SAN cannot validate an IP-literal
//     pairing URL, so serve advertising the auto IP would still be
//     rejected by the Quest browser.
//
// Covered (or ungradeable: nil leaf/IP) returns (zero, false) so
// checkTLS continues with its existing SAN/expiry grading.
//
// Remediation branches on whether init-clinic can cover the address at
// all: a private LAN IP gets a --force init-clinic hint (rotation
// regenerates the CA/tokens, so headsets need new ca.crt installed),
// while a public IP -- which init-clinic rejects outright -- instead
// needs a CA-signed leaf cert issued/renewed to cover it.
func certAdvertiseCoverage(leaf *x509.Certificate, ip net.IP, explicit bool) (doctorCheck, bool) {
	if leaf == nil || ip == nil || certHasIP(leaf.IPAddresses, ip) {
		return doctorCheck{}, false
	}
	sans := formatCertSANs(leaf)
	host := httpsHostLiteral(ip)
	remediation := clinicRemediationForMissingSAN(ip)
	if explicit {
		return doctorCheck{ID: "tls", Name: "TLS certificate", Status: doctorFail,
			Detail: fmt.Sprintf("certificate IP SANs do not cover explicit --advertise-ip %s (%s); Quest 3 will reject https://%s — %s",
				ip, sans, host, remediation)}, true
	}
	return doctorCheck{ID: "tls", Name: "TLS certificate", Status: doctorWarn,
		Detail: fmt.Sprintf("auto-discovered LAN IP %s is not in certificate IP SANs (%s); Quest 3 pairing via https://%s will fail certificate verification — %s",
			ip, sans, host, remediation)}, true
}

// httpsHostLiteral renders an IP as a URL host literal, bracketing IPv6
// addresses (https://[fd00::1]) so the URL parses; IPv4 stays bare.
func httpsHostLiteral(ip net.IP) string {
	if ip != nil && ip.To4() == nil {
		return "[" + ip.String() + "]"
	}
	return ip.String()
}

// isPublicRoutableIP reports whether ip is publicly routable (and thus
// rejected by init-clinic's private-LAN allowlist). It reuses
// validateClinicIP's classification so doctor and init-clinic agree.
func isPublicRoutableIP(ip net.IP) bool {
	if ip == nil {
		return false
	}
	err := validateClinicIP(ip)
	return err != nil && strings.Contains(err.Error(), "publicly routable")
}

// clinicRemediationForMissingSAN is the fix hint for a leaf missing the
// advertised IP SAN. Private LAN IPs: re-run init-clinic --force (the
// rotation regenerates the CA/tokens, so headsets need new ca.crt
// installed). Public IPs: init-clinic rejects them, so issuing/renewing
// a CA-signed leaf cert covering that IP is required instead.
func clinicRemediationForMissingSAN(ip net.IP) string {
	if isPublicRoutableIP(ip) {
		return fmt.Sprintf("init-clinic rejects public IPs; instead issuing/renewing a CA-signed leaf cert covering %s is required (issue or renew a CA-signed leaf certificate covering %s)", ip, ip)
	}
	return fmt.Sprintf("re-run init-clinic --force with --advertise-ip %s or --ip %s to add the missing IP SAN (rotation regenerates the CA/tokens and headsets need new ca.crt installed)", ip, ip)
}

// matchesLANIP reports whether any certificate IP SAN equals a discovered
// non-loopback LAN address on this host.
func matchesLANIP(sanIPs []net.IP) bool {
	eps := transport.DiscoverLANEndpoints()
	for _, san := range sanIPs {
		for _, ep := range eps {
			if san.Equal(ep.IP) {
				return true
			}
		}
	}
	return false
}

// formatAssetCacheStatus renders the one-line structured summary shared by
// every asset-cache detail string, so human output carries the same fields
// as the JSON report.
func formatAssetCacheStatus(st *assetCacheStatus) string {
	return fmt.Sprintf("dir: %s; exists: %t; writable: %t; entries: %d; total_bytes: %d; orphaned_temp_files: %d; active_temp_files: %d",
		st.Dir, st.Exists, st.Writable, st.EntryCount, st.TotalBytes, st.OrphanedTempFiles, st.ActiveTempFiles)
}

// checkAssetCache reports asset-cache readiness and structural integrity
// for the root resolved exactly as prefetch/serve resolve it (flag, then
// OPENCLOUDXR_ASSET_CACHE_DIR, then the per-user default). An empty or
// not-yet-created cache is only a WARN — doctor must not fail solely
// because prefetch has not run — as are orphaned *.tmp/*.part leftovers
// from interrupted downloads. A *.tmp/*.part file a running download
// still owns (it holds a lock on its .part file) is neither a leftover
// nor safe to remove, so it is counted separately and never warned about
// as an orphan. An unwritable cache location, a path that
// is not a directory, or corrupt indexes/entries FAIL, mirroring what
// assetcache.Open would refuse or discard.
func checkAssetCache(dirFlag string) doctorCheck {
	const id, name = "asset-cache", "Asset cache"
	root, _, err := resolveAssetCacheRoot(dirFlag)
	if err != nil {
		st := &assetCacheStatus{Dir: strings.TrimSpace(dirFlag), Remediation: fmt.Sprintf(
			"set --asset-cache-dir <dir> or %s=<dir>, then run opencloudxr prefetch --url <URL> --asset-cache-dir <dir>", assetcache.EnvCacheDir)}
		return doctorCheck{ID: id, Name: name, Status: doctorFail, AssetCache: st,
			Detail: fmt.Sprintf("cannot resolve asset cache dir: %v; %s", err, st.Remediation)}
	}
	st := &assetCacheStatus{Dir: root}
	prefetchHint := fmt.Sprintf("run opencloudxr prefetch --url <URL> --asset-cache-dir %s to populate the cache", root)
	fail := func(detail string) doctorCheck {
		return doctorCheck{ID: id, Name: name, Status: doctorFail, AssetCache: st, Detail: detail}
	}

	info, statErr := os.Stat(root)
	if statErr != nil && !os.IsNotExist(statErr) {
		st.Remediation = fmt.Sprintf("fix permissions on %s (or point --asset-cache-dir elsewhere), then %s", root, prefetchHint)
		return fail(fmt.Sprintf("%s; stat failed: %v; %s", formatAssetCacheStatus(st), statErr, st.Remediation))
	}
	st.Exists = statErr == nil
	if st.Exists && !info.IsDir() {
		st.Remediation = fmt.Sprintf("remove the non-directory at %s (or point --asset-cache-dir elsewhere), then %s", root, prefetchHint)
		return fail(fmt.Sprintf("%s; cache path is not a directory; %s", formatAssetCacheStatus(st), st.Remediation))
	}

	// Writability is probed for real (create + remove a temp file): for
	// an existing cache inside the cache dir itself, otherwise in the
	// nearest existing ancestor that prefetch would create the cache
	// under.
	probeDir := root
	if !st.Exists {
		probeDir = nearestExistingPath(root)
	}
	if probeDir == "" {
		st.Remediation = fmt.Sprintf("create the cache parent directory writable, then %s", prefetchHint)
		return fail(fmt.Sprintf("%s; no existing parent directory to probe for writability; %s", formatAssetCacheStatus(st), st.Remediation))
	}
	writable, probeErr := probeDirWritable(probeDir)
	st.Writable = writable
	if !writable {
		st.Remediation = fmt.Sprintf("fix ownership/permissions on %s (or point --asset-cache-dir elsewhere), then %s", probeDir, prefetchHint)
		return fail(fmt.Sprintf("%s; not writable (probed %s: %v); %s", formatAssetCacheStatus(st), probeDir, probeErr, st.Remediation))
	}

	if !st.Exists {
		st.Remediation = prefetchHint
		return doctorCheck{ID: id, Name: name, Status: doctorWarn, AssetCache: st,
			Detail: fmt.Sprintf("%s; cache does not exist yet (not yet prefetched); %s", formatAssetCacheStatus(st), st.Remediation)}
	}

	scanRoot := root
	if resolved, rerr := filepath.EvalSymlinks(root); rerr == nil {
		scanRoot = resolved
	}
	scanAssetCacheRoot(scanRoot, st)
	summary := formatAssetCacheStatus(st)

	if st.CorruptIndexes > 0 || st.CorruptEntries > 0 {
		st.Remediation = fmt.Sprintf("back up or remove the corrupt cache data under %s, then %s", root, prefetchHint)
		return fail(fmt.Sprintf("%s; corrupt_indexes: %d; corrupt_entries: %d; %s; %s",
			summary, st.CorruptIndexes, st.CorruptEntries, st.scanProblem, st.Remediation))
	}
	// Temporary files a running download still owns were counted apart
	// from the orphans (see scanAssetCacheRoot): name them as in use by
	// that download, never as leftovers that are safe to remove.
	activeNote := ""
	if st.ActiveTempFiles > 0 {
		activeNote = fmt.Sprintf("; %d temporary file(s) (*.tmp/*.part) in use by a running download (not orphaned, left alone)", st.ActiveTempFiles)
	}
	if st.EntryCount == 0 {
		st.Remediation = prefetchHint
		detail := fmt.Sprintf("%s; cache is empty (not yet prefetched)%s; %s", summary, activeNote, st.Remediation)
		if st.OrphanedTempFiles > 0 {
			detail = fmt.Sprintf("%s; cache is empty (not yet prefetched) with %d orphaned temporary file(s) (*.tmp/*.part) from interrupted downloads (safe to remove; the next cache open cleans them)%s; %s",
				summary, st.OrphanedTempFiles, activeNote, st.Remediation)
		}
		return doctorCheck{ID: id, Name: name, Status: doctorWarn, AssetCache: st, Detail: detail}
	}
	if st.OrphanedTempFiles > 0 {
		st.Remediation = fmt.Sprintf("orphaned temporary files are leftovers from interrupted downloads (safe to remove, or %s; the next cache open cleans them)", prefetchHint)
		return doctorCheck{ID: id, Name: name, Status: doctorWarn, AssetCache: st,
			Detail: fmt.Sprintf("%s; %d orphaned temporary file(s) (*.tmp/*.part) from interrupted downloads%s; %s",
				summary, st.OrphanedTempFiles, activeNote, st.Remediation)}
	}
	return doctorCheck{ID: id, Name: name, Status: doctorPass, AssetCache: st,
		Detail: fmt.Sprintf("%s; indexed entries verified present with matching sizes%s", summary, activeNote)}
}

// countTempFile counts one *.tmp/*.part file. A live download holds a lock on
// its .part file while it streams. Never call such a file a leftover that is
// safe to remove, and never wait for its lock: only a provably unlocked
// temporary file counts as orphaned.
func countTempFile(path string, st *assetCacheStatus) {
	if inUse, err := assetcache.PartInUse(path); err != nil || inUse {
		st.ActiveTempFiles++
	} else {
		st.OrphanedTempFiles++
	}
}

// scanAssetCacheRoot fills the counters of st by walking the cache root:
// every index.json found (one per origin subdir, or the root itself when
// pointed straight at an origin dir) contributes its entries, each of
// which must name a present regular blob of the indexed size, and every
// *.tmp/*.part file counts as an orphaned temporary — unless a running
// download still owns it. Doctor may run alongside serve --url or
// prefetch, and such a file is live work, so scanAssetCacheRoot probes
// each temporary file with assetcache.PartInUse (read-only, never waits,
// never deletes): locked files — and files whose lock state cannot be
// proven free — count as active, not orphaned. Full
// sha256 verification happens on cache reads (assetcache.Get), exactly
// as the cache's own open-time pruning checks structure and size.
func scanAssetCacheRoot(root string, st *assetCacheStatus) {
	var problem string
	noteProblem := func(format string, args ...any) {
		if problem == "" {
			problem = fmt.Sprintf(format, args...)
		}
	}
	_ = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			st.CorruptEntries++
			noteProblem("walk error at %s: %v", path, err)
			return nil
		}
		if d.IsDir() || !d.Type().IsRegular() {
			return nil
		}
		lower := strings.ToLower(d.Name())
		if strings.HasSuffix(lower, ".tmp") || strings.HasSuffix(lower, ".part") {
			countTempFile(path, st)
			return nil
		}
		if d.Name() != "index.json" {
			return nil
		}
		raw, rerr := os.ReadFile(filepath.Clean(path)) //nolint:gosec // own cache dir, index file we wrote
		if rerr != nil {
			st.CorruptIndexes++
			noteProblem("unreadable index %s: %v", path, rerr)
			return nil
		}
		var idx map[string]assetcache.Entry
		if jerr := json.Unmarshal(raw, &idx); jerr != nil || idx == nil {
			st.CorruptIndexes++
			noteProblem("corrupt index %s: %v", path, jerr)
			return nil
		}
		dir := filepath.Dir(path)
		for url, e := range idx {
			st.EntryCount++
			st.TotalBytes += e.Bytes
			bad := e.Bytes < 0 || !isCacheBlobName(e.File) ||
				(e.SHA256 != "" && !strings.EqualFold(e.File, e.SHA256))
			if !bad {
				fi, ferr := os.Stat(filepath.Join(dir, e.File))
				bad = ferr != nil || !fi.Mode().IsRegular() || fi.Size() != e.Bytes
			}
			if bad {
				st.CorruptEntries++
				noteProblem("corrupt entry for %q in %s (file %q, bytes %d)", url, path, e.File, e.Bytes)
			}
		}
		return nil
	})
	st.scanProblem = problem
}

// isCacheBlobName mirrors assetcache's content-addressed blob naming:
// exactly 64 lower-case hex characters (the body sha256).
func isCacheBlobName(name string) bool {
	if len(name) != 64 {
		return false
	}
	for _, r := range name {
		if (r < '0' || r > '9') && (r < 'a' || r > 'f') {
			return false
		}
	}
	return true
}

// probeDirWritable reports whether dir accepts a freshly created temp
// file (removed immediately), so the answer reflects real access —
// ownership, mode bits and ACLs — for the current user.
func probeDirWritable(dir string) (bool, error) {
	f, err := os.CreateTemp(dir, ".doctor-write-probe-*.tmp")
	if err != nil {
		return false, err
	}
	name := f.Name()
	if cerr := f.Close(); cerr != nil {
		_ = os.Remove(name)
		return false, cerr
	}
	return true, os.Remove(name)
}

// nearestExistingPath walks up from p to the first path that exists.
func nearestExistingPath(p string) string {
	cur := filepath.Clean(p)
	for {
		if _, err := os.Stat(cur); err == nil {
			return cur
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return ""
		}
		cur = parent
	}
}

// checkPortBind verifies TCP/UDP bindability with an ephemeral listen+close
// probe that never steals the port (racy only if a rival binds in between).
func checkPortBind(network, addr string) doctorCheck {
	id := "port-tcp"
	name := "TCP " + addr
	if network == "udp" {
		id = "port-udp"
		name = "UDP " + addr
	}
	if err := probeBindable(network, addr); err != nil {
		return doctorCheck{ID: id, Name: name, Status: doctorFail,
			Detail: fmt.Sprintf("cannot bind %s %s: %v (already serving?)", network, addr, err)}
	}
	return doctorCheck{ID: id, Name: name, Status: doctorPass,
		Detail: fmt.Sprintf("%s %s free", network, addr)}
}

// probeBindable listens on addr then closes immediately.
func probeBindable(network, addr string) error {
	switch network {
	case "tcp":
		ln, err := net.Listen("tcp", addr)
		if err != nil {
			return err
		}
		return ln.Close()
	case "udp":
		uaddr, err := net.ResolveUDPAddr("udp", addr)
		if err != nil {
			return err
		}
		c, err := net.ListenUDP("udp", uaddr)
		if err != nil {
			return err
		}
		return c.Close()
	default:
		return fmt.Errorf("unsupported network %q", network)
	}
}

// checkChrome resolves the --url mode browser binary.
func checkChrome(explicit string) doctorCheck {
	bin, err := urlbridge.FindChromeBin(explicit)
	if err != nil {
		if explicit != "" {
			return doctorCheck{ID: "chrome", Name: "Chrome/Chromium",
				Status: doctorFail, Detail: err.Error()}
		}
		return doctorCheck{ID: "chrome", Name: "Chrome/Chromium",
			Status: doctorWarn, Detail: "no Chrome/Chromium found (--url mode needs --chrome-bin)"}
	}
	return doctorCheck{ID: "chrome", Name: "Chrome/Chromium",
		Status: doctorPass, Detail: "found " + bin}
}

// checkMacOSVersion gates CoreAudio Process Tap system-audio on macOS >= 14.2.
func checkMacOSVersion() doctorCheck {
	if runtime.GOOS != "darwin" {
		return doctorCheck{ID: "macos", Name: "macOS version",
			Status: doctorWarn, Detail: fmt.Sprintf("%s: --system-audio Process Tap requires macOS 14.2+", runtime.GOOS)}
	}
	out, err := macOSProductVersion(1500 * time.Millisecond)
	if err != nil {
		return doctorCheck{ID: "macos", Name: "macOS version",
			Status: doctorWarn, Detail: "sw_vers unavailable: " + err.Error()}
	}
	maj, min, patch, err := parseMacOSVersion(out)
	if err != nil {
		return doctorCheck{ID: "macos", Name: "macOS version",
			Status: doctorWarn, Detail: "unparseable version " + strconv.Quote(out)}
	}
	ver := fmt.Sprintf("%d.%d.%d", maj, min, patch)
	if maj > 14 || (maj == 14 && min >= 2) {
		return doctorCheck{ID: "macos", Name: "macOS version",
			Status: doctorPass, Detail: "macOS " + ver + " (system-audio Process Tap supported)"}
	}
	return doctorCheck{ID: "macos", Name: "macOS version",
		Status: doctorWarn, Detail: "macOS " + ver + " < 14.2 (--system-audio unavailable, spatial fallback)"}
}

// macOSProductVersion returns `sw_vers -productVersion` (or sysctl fallback).
func macOSProductVersion(timeout time.Duration) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	if out, err := exec.CommandContext(ctx, "/usr/bin/sw_vers", "-productVersion").Output(); err == nil {
		if v := strings.TrimSpace(string(out)); v != "" {
			return v, nil
		}
	}
	out, err := exec.CommandContext(ctx, "/usr/sbin/sysctl", "-n", "kern.osproductversion").Output()
	if err != nil {
		return "", err
	}
	if v := strings.TrimSpace(string(out)); v != "" {
		return v, nil
	}
	return "", errors.New("empty version")
}

// parseMacOSVersion parses "14.2", "14.2.1", "15.1" into (major, minor, patch).
func parseMacOSVersion(s string) (major, minor, patch int, err error) {
	s = strings.TrimSpace(s)
	parts := strings.Split(s, ".")
	if len(parts) < 2 || len(parts) > 3 {
		return 0, 0, 0, fmt.Errorf("invalid macOS version %q", s)
	}
	nums := make([]int, 3)
	for i, p := range parts {
		n, convErr := strconv.Atoi(strings.TrimSpace(p))
		if convErr != nil || n < 0 || n > 99 {
			return 0, 0, 0, fmt.Errorf("invalid macOS version %q", s)
		}
		nums[i] = n
	}
	return nums[0], nums[1], nums[2], nil
}

// checkADB is informational only: it never returns FAIL.
func checkADB(timeout time.Duration) doctorCheck {
	adbPath, err := exec.LookPath("adb")
	if err != nil {
		return doctorCheck{ID: "adb", Name: "ADB headset",
			Status: doctorWarn, Detail: "adb not on PATH (optional; Quest Browser pairing needs no ADB)"}
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, adbPath, "devices", "-l").Output()
	if err != nil {
		var ee *exec.ExitError
		stderr := ""
		if errors.As(err, &ee) {
			stderr = strings.TrimSpace(string(bytes.TrimSpace(ee.Stderr)))
		}
		return doctorCheck{ID: "adb", Name: "ADB headset",
			Status: doctorWarn, Detail: strings.TrimSpace("adb query failed: " + stderr + " " + err.Error())}
	}
	return adbDoctorCheck(string(out))
}

// parseADBDevices parses `adb devices -l` output into a usable count and
// the states of attached-but-unusable devices. Only the exact state in
// the second column ("device") counts as usable: later fields such as
// "device:<name>" on a recovery line, or the developer.android.com URL
// on a Linux "no permissions" line, must not count. Header and daemon
// start-up lines are skipped wherever they appear. Serials (the first
// column) are never retained.
func parseADBDevices(out string) (usable int, unusable []string) {
	for _, ln := range strings.Split(out, "\n") {
		ln = strings.TrimSpace(ln)
		if ln == "" || strings.HasPrefix(ln, "*") || strings.HasPrefix(ln, "List of devices") {
			continue
		}
		fields := strings.Fields(ln)
		if len(fields) < 2 {
			continue
		}
		state := fields[1]
		// Linux reports this state as two words.
		if state == "no" && len(fields) >= 3 && fields[2] == "permissions" {
			state = "no permissions"
		}
		if state == "device" {
			usable++
		} else {
			unusable = append(unusable, state)
		}
	}
	return usable, unusable
}

// formatADBUnusableStates renders unusable states (deduplicated, in
// first-seen order) with a short next step for the known states. Other
// states are named as-is. It never includes device serials.
func formatADBUnusableStates(states []string) string {
	seen := make(map[string]bool, len(states))
	parts := make([]string, 0, len(states))
	for _, state := range states {
		if seen[state] {
			continue
		}
		seen[state] = true
		switch state {
		case "unauthorized":
			parts = append(parts, "unauthorized (accept the USB debugging prompt in the headset)")
		case "offline":
			parts = append(parts, "offline (reconnect the cable)")
		case "no permissions":
			parts = append(parts, "no permissions (fix the udev rules)")
		default:
			parts = append(parts, state)
		}
	}
	return strings.Join(parts, ", ")
}

// adbDoctorCheck grades raw `adb devices -l` output. It is informational
// only and never returns FAIL.
func adbDoctorCheck(out string) doctorCheck {
	usable, unusable := parseADBDevices(out)
	if usable > 0 {
		detail := fmt.Sprintf("%d device(s) connected", usable)
		if len(unusable) > 0 {
			detail += fmt.Sprintf("; %d device(s) not usable: %s", len(unusable), formatADBUnusableStates(unusable))
		}
		return doctorCheck{ID: "adb", Name: "ADB headset", Status: doctorPass, Detail: detail}
	}
	if len(unusable) > 0 {
		return doctorCheck{ID: "adb", Name: "ADB headset", Status: doctorWarn,
			Detail: fmt.Sprintf("no usable headset attached (%d device(s) not usable: %s; optional, Quest Browser pairing needs no ADB)",
				len(unusable), formatADBUnusableStates(unusable))}
	}
	return doctorCheck{ID: "adb", Name: "ADB headset",
		Status: doctorWarn, Detail: "no headset attached (optional; Quest Browser pairing needs no ADB)"}
}

// doctorOverall folds rows: any FAIL -> FAIL, else any WARN -> WARN, else PASS.
func doctorOverall(checks []doctorCheck) string {
	overall := doctorPass
	for _, c := range checks {
		switch c.Status {
		case doctorFail:
			return doctorFail
		case doctorWarn:
			overall = doctorWarn
		}
	}
	return overall
}

func formatDoctorHuman(rep doctorReport) string {
	var b strings.Builder
	fmt.Fprintf(&b, "opencloudxr doctor (%s, %s) [%s]\n", rep.Version, rep.OS, rep.Overall)
	for _, c := range rep.Checks {
		fmt.Fprintf(&b, "  [%s] %-16s %s\n", c.Status, c.Name, c.Detail)
	}
	switch rep.Overall {
	case doctorPass:
		b.WriteString("  All checks passed. Run: opencloudxr serve --test-pattern\n")
	case doctorWarn:
		b.WriteString("  Warnings only. Native serve works; review --url/--system-audio/TLS/auth rows.\n")
	default:
		b.WriteString("  FAIL: fix failing rows above, then re-run doctor.\n")
	}
	fmt.Fprintf(&b, "  (%.0f ms)\n", rep.ElapsedMs)
	return b.String()
}
