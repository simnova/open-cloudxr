package transport

import (
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

// Failed-auth limiter constants. Ten bad credentials from one IP inside a
// minute block that IP for the rest of the window; the map is capped so a
// spoofed-address flood can never grow it without bound.
const (
	authFailWindow = 60 * time.Second
	authFailLimit  = 10
	authFailMaxIPs = 1024

	// Phase 14: the single-use pairing-code endpoint gets its own, tighter
	// budget (5 failures / 60 s -> 429 on the 6th attempt) so 40-bit codes
	// cannot be brute-forced even if a session token leaks.
	pairFailWindow = 60 * time.Second
	pairFailLimit  = 5
)

type authFailState struct {
	count       int
	windowStart time.Time
}

// authFailureLimiter is a mutex-guarded per-IP 401 tracker. It is only touched
// on auth failure/success paths, never on the 90 Hz streaming hot path.
type authFailureLimiter struct {
	mu      sync.Mutex
	entries map[string]*authFailState
	now     func() time.Time // injectable for tests
	window  time.Duration
	limit   int
}

func newAuthFailureLimiter() *authFailureLimiter {
	return newAuthFailureLimiterWith(authFailLimit, authFailWindow)
}

// newPairingFailureLimiter builds the dedicated /api/auth/pair budget.
func newPairingFailureLimiter() *authFailureLimiter {
	return newAuthFailureLimiterWith(pairFailLimit, pairFailWindow)
}

func newAuthFailureLimiterWith(limit int, window time.Duration) *authFailureLimiter {
	return &authFailureLimiter{
		entries: make(map[string]*authFailState),
		now:     time.Now,
		window:  window,
		limit:   limit,
	}
}

// blocked reports whether ip has exhausted its failure budget in the current
// window. Expired entries are dropped lazily.
func (l *authFailureLimiter) blocked(ip string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	st := l.entries[ip]
	if st == nil {
		return false
	}
	if l.now().Sub(st.windowStart) >= l.window {
		delete(l.entries, ip)
		return false
	}
	return st.count >= l.limit
}

// fail records one failed auth attempt for ip.
func (l *authFailureLimiter) fail(ip string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	st := l.entries[ip]
	if st == nil || now.Sub(st.windowStart) >= l.window {
		if st == nil {
			l.makeRoomLocked(now)
			if len(l.entries) >= authFailMaxIPs {
				// Bounded map: stop tracking new addresses rather than grow.
				return
			}
		}
		st = &authFailState{windowStart: now}
		l.entries[ip] = st
	}
	st.count++
}

// success clears an IP's failure budget after a valid credential.
func (l *authFailureLimiter) success(ip string) {
	l.mu.Lock()
	delete(l.entries, ip)
	l.mu.Unlock()
}

// makeRoomLocked purges expired entries, then evicts the oldest window if the
// map is still at the cap.
func (l *authFailureLimiter) makeRoomLocked(now time.Time) {
	for ip, st := range l.entries {
		if now.Sub(st.windowStart) >= l.window {
			delete(l.entries, ip)
		}
	}
	if len(l.entries) < authFailMaxIPs {
		return
	}
	var oldestIP string
	var oldest time.Time
	for ip, st := range l.entries {
		if oldestIP == "" || st.windowStart.Before(oldest) {
			oldestIP = ip
			oldest = st.windowStart
		}
	}
	if oldestIP != "" {
		delete(l.entries, oldestIP)
	}
}

// clientIP extracts the peer IP from RemoteAddr, normalizing IPv6 forms.
func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	host = strings.Trim(host, "[]")
	if ip := net.ParseIP(host); ip != nil {
		return ip.String()
	}
	return host
}

// isLoopbackRemote reports whether a RemoteAddr belongs to 127.0.0.1/::1.
func isLoopbackRemote(remote string) bool {
	host, _, err := net.SplitHostPort(remote)
	if err != nil {
		host = remote
	}
	ip := net.ParseIP(strings.Trim(host, "[]"))
	return ip != nil && ip.IsLoopback()
}
