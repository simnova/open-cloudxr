// auth_sessions.go -- Phase 14: in-memory browser session cookies and
// single-use headset pairing codes.
//
// Nothing in this file is ever persisted: a server restart wipes every
// session and pairing code. It is only touched on HTTP/handshake auth paths,
// never on the 90 Hz media hot path.

package transport

import (
	"crypto/rand"
	"encoding/hex"
	"strings"
	"sync"
	"time"
)

const (
	// sessionCookieName is the host-only HttpOnly cookie carrying the
	// browser session ID. It is never read or written by page JavaScript.
	sessionCookieName = "ocx_session"
	// sessionTTL is fixed at 8 hours; there is no sliding renewal.
	sessionTTL = 8 * time.Hour
	// sessionIDBytes is 32 random bytes -> 64 lowercase hex characters.
	sessionIDBytes = 32

	// pairingCodeTTL is the short single-use headset unlock window.
	pairingCodeTTL = 120 * time.Second
	// pairingCodeChars is the raw Crockford base32 length (40 bits).
	pairingCodeChars = 8
	// crockfordAlphabet omits I, L, O, and U to avoid visual ambiguity.
	crockfordAlphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

	// authStorePruneEvery bounds how often expired entries are swept.
	authStorePruneEvery = 30 * time.Second
	// authStorePruneThreshold forces a sweep once a store grows large even
	// inside the prune interval.
	authStorePruneThreshold = 4096
)

// sessionStore is a mutex-guarded, in-memory sessionID -> expiry map.
type sessionStore struct {
	mu        sync.Mutex
	sessions  map[string]time.Time
	now       func() time.Time // injectable for tests
	lastPrune time.Time
}

func newSessionStore() *sessionStore {
	return &sessionStore{
		sessions: make(map[string]time.Time),
		now:      time.Now,
	}
}

// Create mints a fresh 32-byte random session ID (64 hex chars) with an 8 hour
// expiry. It returns "" only if the system CSPRNG fails.
func (st *sessionStore) Create() string {
	var raw [sessionIDBytes]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return ""
	}
	id := hex.EncodeToString(raw[:])
	now := st.now()
	st.mu.Lock()
	st.pruneLocked(now)
	st.sessions[id] = now.Add(sessionTTL)
	st.mu.Unlock()
	return id
}

// Validate reports whether id is a live, unexpired session. Expired entries
// are deleted lazily; an invalid or empty id is always false.
func (st *sessionStore) Validate(id string) bool {
	if id == "" {
		return false
	}
	now := st.now()
	st.mu.Lock()
	exp, ok := st.sessions[id]
	if ok && !now.Before(exp) {
		delete(st.sessions, id)
		ok = false
	}
	st.pruneLocked(now)
	st.mu.Unlock()
	return ok
}

// Delete immediately invalidates id (logout).
func (st *sessionStore) Delete(id string) {
	if id == "" {
		return
	}
	st.mu.Lock()
	delete(st.sessions, id)
	st.mu.Unlock()
}

func (st *sessionStore) pruneLocked(now time.Time) {
	if now.Sub(st.lastPrune) < authStorePruneEvery && len(st.sessions) < authStorePruneThreshold {
		return
	}
	for id, exp := range st.sessions {
		if !now.Before(exp) {
			delete(st.sessions, id)
		}
	}
	st.lastPrune = now
}

// pairingCodeStore is a mutex-guarded, in-memory code -> expiry map. Codes are
// stored normalized (uppercase, no hyphen); Consume deletes on match so a
// replayed code can never succeed twice.
type pairingCodeStore struct {
	mu    sync.Mutex
	codes map[string]time.Time
	now   func() time.Time // injectable for tests
}

func newPairingCodeStore() *pairingCodeStore {
	return &pairingCodeStore{
		codes: make(map[string]time.Time),
		now:   time.Now,
	}
}

// Mint generates one unique 8-character Crockford base32 code with a 120 s
// TTL and returns it formatted as XXXX-XXXX. Uniqueness against live codes is
// checked under the lock; the 40-bit space makes collisions rare anyway.
func (p *pairingCodeStore) Mint() (string, error) {
	for {
		code, err := randomPairingCode()
		if err != nil {
			return "", err
		}
		now := p.now()
		p.mu.Lock()
		p.pruneLocked(now)
		_, exists := p.codes[code]
		if !exists {
			p.codes[code] = now.Add(pairingCodeTTL)
		}
		p.mu.Unlock()
		if !exists {
			return formatPairingCode(code), nil
		}
	}
}

// Consume validates raw (accepted with/without hyphen, case-insensitive) and
// deletes it immediately, whether it was live or expired. Single use: the
// second Consume of the same code always fails.
func (p *pairingCodeStore) Consume(raw string) bool {
	code := normalizePairingCode(raw)
	if code == "" {
		return false
	}
	now := p.now()
	p.mu.Lock()
	exp, ok := p.codes[code]
	if ok {
		delete(p.codes, code)
	}
	p.mu.Unlock()
	return ok && now.Before(exp)
}

func (p *pairingCodeStore) pruneLocked(now time.Time) {
	for code, exp := range p.codes {
		if !now.Before(exp) {
			delete(p.codes, code)
		}
	}
}

// randomPairingCode returns 8 uniform Crockford base32 characters. 256 is an
// exact multiple of 32, so byte%32 has no modulo bias.
func randomPairingCode() (string, error) {
	var raw [pairingCodeChars]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	var b strings.Builder
	b.Grow(pairingCodeChars)
	for _, v := range raw {
		b.WriteByte(crockfordAlphabet[int(v)%len(crockfordAlphabet)])
	}
	return b.String(), nil
}

// normalizePairingCode uppercases, strips hyphens/spaces, and applies the
// standard Crockford ambiguity mapping (O->0, I/L->1). It returns "" when the
// result is not exactly 8 alphabet characters.
func normalizePairingCode(raw string) string {
	var b strings.Builder
	b.Grow(pairingCodeChars)
	for _, r := range strings.ToUpper(strings.TrimSpace(raw)) {
		switch r {
		case '-', ' ':
			continue
		case 'O':
			r = '0'
		case 'I', 'L':
			r = '1'
		}
		if !strings.ContainsRune(crockfordAlphabet, r) {
			return ""
		}
		b.WriteRune(r)
		if b.Len() > pairingCodeChars {
			return ""
		}
	}
	if b.Len() != pairingCodeChars {
		return ""
	}
	return b.String()
}

// formatPairingCode renders an 8-character code as XXXX-XXXX for display.
func formatPairingCode(code string) string {
	if len(code) != pairingCodeChars {
		return code
	}
	return code[:4] + "-" + code[4:]
}
