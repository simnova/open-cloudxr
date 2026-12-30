// stream_ticket_test.go: single-use tickets that open /q72b for a browser,
// which sends no Cookie header on WebTransport.
package transport

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/quic-go/webtransport-go"
)

// lockedBuffer collects log output from the server's goroutines.
type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

const ticketHostBody = `{"host":"127.0.0.1"}`

func mintStreamTicket(t *testing.T, srv *Server, token, cookie string) string {
	t.Helper()
	resp, body := phase14Do(t, http.DefaultClient, http.MethodPost,
		"http://"+srv.HTTPAddr()+"/api/auth/stream-ticket", token, cookie, "", ticketHostBody)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("stream-ticket = %d, want 200", resp.StatusCode)
	}
	if got := resp.Header.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", got)
	}
	var out struct {
		Ticket string `json:"ticket"`
		TTLSec int    `json:"ttlSec"`
	}
	if err := json.Unmarshal([]byte(body), &out); err != nil {
		t.Fatalf("decode ticket: %v", err)
	}
	if len(out.Ticket) != 2*streamTicketBytes || out.TTLSec != 30 {
		t.Fatalf("ticket length = %d ttl = %d, want %d and 30", len(out.Ticket), out.TTLSec, 2*streamTicketBytes)
	}
	return out.Ticket
}

// dialTicket opens /q72b with nothing but the ticket: no Cookie, no headers.
func dialTicket(t *testing.T, srv *Server, ticket string) (int, *webtransport.Session) {
	t.Helper()
	tr := &webtransport.Transport{TLSClientConfig: &tls.Config{
		InsecureSkipVerify: true, //nolint:gosec // hermetic loopback test cert
		NextProtos:         []string{"h3"},
	}}
	t.Cleanup(func() { _ = tr.Close() })
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	resp, sess, err := tr.Dial(ctx, "https://"+srv.WTAddr()+"/q72b?ticket="+ticket, nil)
	if resp == nil {
		t.Fatalf("no response from /q72b: %v", err)
	}
	if err != nil {
		return resp.StatusCode, nil
	}
	return resp.StatusCode, sess
}

func TestStreamTicketOpensStreamOnce(t *testing.T) {
	logs := &lockedBuffer{}
	srv := startPhase6Server(t, ServerConfig{
		Token:  phase14SessionToken,
		Logger: slog.New(slog.NewTextHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug})),
	})
	base := "http://" + srv.HTTPAddr()

	// The clinic flow: the headset only ever holds a pairing code.
	_, body := phase14Do(t, http.DefaultClient, http.MethodPost, base+"/api/pair/mint", phase14SessionToken, "", "", "{}")
	var mint struct {
		Code string `json:"code"`
	}
	if err := json.Unmarshal([]byte(body), &mint); err != nil {
		t.Fatalf("decode mint: %v", err)
	}
	resp, _ := phase14Do(t, http.DefaultClient, http.MethodPost, base+"/api/auth/pair", "", "", "", `{"code":"`+mint.Code+`"}`)
	cookie := phase14CookieHeader(phase14SessionCookie(t, resp))

	live := mintStreamTicket(t, srv, "", cookie)
	expired := mintStreamTicket(t, srv, "", cookie)
	loggedOut := mintStreamTicket(t, srv, "", cookie)
	status, sess := dialTicket(t, srv, live)
	if sess == nil {
		t.Fatalf("ticket-only /q72b = %d, want a session", status)
	}
	deadline := time.Now().Add(5 * time.Second)
	for !srv.Connected() && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	gen := srv.currentSessGen()

	reject := func(name, ticket string) {
		t.Helper()
		status, extra := dialTicket(t, srv, ticket)
		if extra != nil {
			_ = extra.CloseWithError(0, "unexpected")
		}
		if status != http.StatusUnauthorized {
			t.Errorf("%s ticket = %d, want 401", name, status)
		}
		if !srv.Connected() || srv.currentSessGen() != gen || sess.Context().Err() != nil {
			t.Fatalf("%s ticket disturbed the live session", name)
		}
	}
	reject("replayed", live)
	reject("unknown", strings.Repeat("0", 2*streamTicketBytes))
	reject("empty", "")

	srv.tickets.mu.Lock()
	entry := srv.tickets.tickets[expired]
	entry.expires = time.Now().Add(-time.Second)
	srv.tickets.tickets[expired] = entry
	srv.tickets.mu.Unlock()
	reject("expired", expired)

	phase14Do(t, http.DefaultClient, http.MethodPost, base+"/api/auth/logout", "", cookie, "", "{}")
	reject("logged-out", loggedOut)

	for _, secret := range []string{live, expired, loggedOut, phase14SessionToken} {
		if strings.Contains(logs.String(), secret) {
			t.Fatal("a ticket or token was logged")
		}
	}
}

func TestStreamTicketDiesWithExpiredSession(t *testing.T) {
	srv := startPhase6Server(t, ServerConfig{Token: phase14SessionToken})
	c := phase14Unlock(t, http.DefaultClient, "http://"+srv.HTTPAddr(), phase14SessionToken)
	ticket := mintStreamTicket(t, srv, "", phase14CookieHeader(c))
	srv.sessions.mu.Lock()
	srv.sessions.sessions[c.Value] = time.Now().Add(-time.Second)
	srv.sessions.mu.Unlock()
	if status, _ := dialTicket(t, srv, ticket); status != http.StatusUnauthorized {
		t.Fatalf("ticket of an expired session = %d, want 401", status)
	}
}

func TestStreamTicketMintedByTokenNeedsNoSession(t *testing.T) {
	srv := startPhase6Server(t, ServerConfig{Token: phase14SessionToken})
	status, sess := dialTicket(t, srv, mintStreamTicket(t, srv, phase14SessionToken, ""))
	if sess == nil {
		t.Fatalf("token-minted ticket = %d, want a session", status)
	}
}

func TestStreamTicketNeverAuthorizesAPI(t *testing.T) {
	srv := startPhase6Server(t, ServerConfig{Token: phase14SessionToken})
	base := "http://" + srv.HTTPAddr()
	ticket := mintStreamTicket(t, srv, phase14SessionToken, "")
	for _, query := range []string{"ticket", "token"} {
		resp, _ := phase14Do(t, http.DefaultClient, http.MethodGet, base+"/api/status?"+query+"="+ticket, "", "", "", "")
		if resp.StatusCode != http.StatusUnauthorized {
			t.Errorf("/api/status?%s= = %d, want 401", query, resp.StatusCode)
		}
	}
	resp, _ := phase14Do(t, http.DefaultClient, http.MethodPost, base+"/api/auth/stream-ticket?ticket="+ticket, "", "", "", ticketHostBody)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Errorf("a ticket minted a ticket: %d, want 401", resp.StatusCode)
	}
	if status, sess := dialTicket(t, srv, ticket); sess == nil {
		t.Errorf("ticket after API attempts = %d, want still unused", status)
	}
}

func TestStreamTicketMintRefusals(t *testing.T) {
	srv := startPhase6Server(t, ServerConfig{Token: phase14SessionToken, MetricsToken: phase14MetricsToken})
	url := "http://" + srv.HTTPAddr() + "/api/auth/stream-ticket"
	for _, tc := range []struct {
		name, method, token, origin, body string
		want                              int
	}{
		{"anonymous", http.MethodPost, "", "", ticketHostBody, http.StatusUnauthorized},
		{"metrics token", http.MethodPost, phase14MetricsToken, "", ticketHostBody, http.StatusUnauthorized},
		{"foreign origin", http.MethodPost, phase14SessionToken, "https://evil.example", ticketHostBody, http.StatusForbidden},
		{"foreign stream host", http.MethodPost, phase14SessionToken, "", `{"host":"evil.example"}`, http.StatusForbidden},
		{"no stream host", http.MethodPost, phase14SessionToken, "", `{}`, http.StatusForbidden},
		{"bad body", http.MethodPost, phase14SessionToken, "", `nope`, http.StatusBadRequest},
		{"GET", http.MethodGet, phase14SessionToken, "", "", http.StatusMethodNotAllowed},
	} {
		resp, _ := phase14Do(t, http.DefaultClient, tc.method, url, tc.token, "", tc.origin, tc.body)
		if resp.StatusCode != tc.want {
			t.Errorf("%s = %d, want %d", tc.name, resp.StatusCode, tc.want)
		}
	}
	resp, _ := phase14Do(t, http.DefaultClient, http.MethodPost, url, phase14SessionToken, "", "", `{"host":"[::1]"}`)
	if resp.StatusCode != http.StatusOK {
		t.Errorf("bracketed IPv6 host = %d, want 200", resp.StatusCode)
	}
}

func TestStreamTicketOpenModeNeedsNone(t *testing.T) {
	srv := startPhase6Server(t, ServerConfig{})
	resp, body := phase14Do(t, http.DefaultClient, http.MethodPost,
		"http://"+srv.HTTPAddr()+"/api/auth/stream-ticket", "", "", "", ticketHostBody)
	if resp.StatusCode != http.StatusOK || strings.TrimSpace(body) != `{"ticket":""}` {
		t.Fatalf("open mode = %d %s, want an empty ticket", resp.StatusCode, body)
	}
}

func TestStreamTicketStoreIsBounded(t *testing.T) {
	st := newStreamTicketStore()
	now := time.Now()
	st.now = func() time.Time { now = now.Add(time.Microsecond); return now }
	first, _ := st.Mint("")
	var last string
	for i := 0; i < streamTicketMax; i++ {
		last, _ = st.Mint("")
	}
	if len(st.tickets) != streamTicketMax {
		t.Fatalf("store holds %d tickets, want %d", len(st.tickets), streamTicketMax)
	}
	if _, ok := st.Consume(first); ok {
		t.Fatal("the oldest ticket survived a full store")
	}
	if _, ok := st.Consume(last); !ok {
		t.Fatal("the newest ticket was dropped")
	}
}
