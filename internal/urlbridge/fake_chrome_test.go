package urlbridge

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// The supervisor tests launch this test binary as the "browser": with
// fakeChromeEnv set it serves a fake CDP endpoint on the port it is given and
// does what the test tells it over a loopback control connection. That covers
// the real exec, kill, wait and profile cleanup without a real Chrome.
const fakeChromeEnv = "OPENCLOUDXR_TEST_FAKE_CHROME_CTRL"

func TestMain(m *testing.M) {
	if ctrl := os.Getenv(fakeChromeEnv); ctrl != "" {
		runFakeChrome(ctrl)
	}
	os.Exit(m.Run())
}

// fakeEvent is one line from the fake browser: a hello (PID set), or a CDP
// command it received (Method set).
type fakeEvent struct {
	PID     int            `json:"pid,omitempty"`
	UserDir string         `json:"userDir,omitempty"`
	ID      int            `json:"id,omitempty"`
	Method  string         `json:"method,omitempty"`
	Params  map[string]any `json:"params,omitempty"`
}

// runFakeChrome never returns. Losing the control connection ends it, so a
// failed test cannot leave a process behind.
func runFakeChrome(ctrl string) {
	var port, userDir string
	for _, arg := range os.Args[1:] {
		if v, ok := strings.CutPrefix(arg, "--remote-debugging-port="); ok {
			port = v
		}
		if v, ok := strings.CutPrefix(arg, "--user-data-dir="); ok {
			userDir = v
		}
	}
	conn, err := net.Dial("tcp", ctrl)
	if err != nil {
		os.Exit(90)
	}
	var mu sync.Mutex
	enc := json.NewEncoder(conn)
	report := func(ev fakeEvent) {
		mu.Lock()
		defer mu.Unlock()
		_ = enc.Encode(ev)
	}
	_ = os.WriteFile(userDir+"/Preferences", []byte("{}"), 0o600)
	report(fakeEvent{PID: os.Getpid(), UserDir: userDir})

	// Runtime.evaluate replies, enabled by an "evalafter <n>" control
	// command: the first n evaluates answer WAITING, later ones ACTIVE
	// (n < 0 answers WAITING forever). Off by default, matching a browser
	// that never answers CDP commands — the supervisor tests rely on that.
	var evalMu sync.Mutex
	evalRespond, evalAfter, evalSeen := false, -1, 0

	var cdp *WSConn
	mux := http.NewServeMux()
	mux.HandleFunc("/json", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = fmt.Fprintf(w, `[{"type":"page","webSocketDebuggerUrl":"ws://127.0.0.1:%s/cdp"}]`, port)
	})
	mux.HandleFunc("/cdp", func(w http.ResponseWriter, r *http.Request) {
		ws, upErr := UpgradeWS(w, r)
		if upErr != nil {
			return
		}
		mu.Lock()
		cdp = ws
		mu.Unlock()
		for {
			_, msg, readErr := ws.ReadMessage()
			if readErr != nil {
				return
			}
			var ev fakeEvent
			_ = json.Unmarshal(msg, &ev)
			report(ev)
			if ev.Method == "Runtime.evaluate" {
				evalMu.Lock()
				respond := evalRespond
				val := "WAITING"
				if respond {
					evalSeen++
					if evalAfter >= 0 && evalSeen > evalAfter {
						val = "ACTIVE"
					}
				}
				evalMu.Unlock()
				if respond {
					resp, _ := json.Marshal(map[string]any{
						"id":     ev.ID,
						"result": map[string]any{"result": map[string]any{"type": "string", "value": val}},
					})
					_ = ws.WriteText(resp)
				}
			}
		}
	})

	lines := bufio.NewScanner(conn)
	for lines.Scan() {
		cmd, arg, _ := strings.Cut(lines.Text(), " ")
		switch cmd {
		case "evalafter":
			n, convErr := strconv.Atoi(arg)
			if convErr == nil {
				evalMu.Lock()
				evalRespond, evalAfter, evalSeen = true, n, 0
				evalMu.Unlock()
			}
		case "evaloff":
			evalMu.Lock()
			evalRespond = false
			evalMu.Unlock()
		case "serve":
			ln, lnErr := net.Listen("tcp", "127.0.0.1:"+port)
			if lnErr != nil {
				os.Exit(91)
			}
			go func() { _ = http.Serve(ln, mux) }() //nolint:gosec // loopback test fake
		case "exit":
			code, _ := strconv.Atoi(arg)
			os.Exit(code)
		case "dropcdp":
			mu.Lock()
			_ = cdp.Close()
			mu.Unlock()
		case "emitlarge":
			mu.Lock()
			_ = cdp.WriteText(bytes.Repeat([]byte{' '}, wsMaxPayload+1))
			mu.Unlock()
		case "emit":
			mu.Lock()
			_ = cdp.WriteText([]byte(arg))
			mu.Unlock()
		}
	}
	os.Exit(92)
}

// fakeChromes accepts the control connection of every browser a test launches.
type fakeChromes struct {
	bin string
	ln  net.Listener
}

type fakeChrome struct {
	fakeEvent
	conn   net.Conn
	events chan fakeEvent
	gone   chan struct{} // closed when the process has exited
}

func newFakeChromes(t *testing.T) *fakeChromes {
	t.Helper()
	bin, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	t.Setenv(fakeChromeEnv, ln.Addr().String())
	return &fakeChromes{bin: bin, ln: ln}
}

// accept waits for the next launch, or returns nil after the timeout.
func (f *fakeChromes) accept(t *testing.T, timeout time.Duration) *fakeChrome {
	t.Helper()
	_ = f.ln.(*net.TCPListener).SetDeadline(time.Now().Add(timeout))
	conn, err := f.ln.Accept()
	if err != nil {
		return nil
	}
	t.Cleanup(func() { _ = conn.Close() })
	c := &fakeChrome{conn: conn, events: make(chan fakeEvent, 256), gone: make(chan struct{})}
	dec := json.NewDecoder(conn)
	if err := dec.Decode(&c.fakeEvent); err != nil {
		t.Fatalf("fake chrome hello: %v", err)
	}
	go func() {
		defer close(c.gone)
		for {
			var ev fakeEvent
			if dec.Decode(&ev) != nil {
				return
			}
			c.events <- ev
		}
	}()
	return c
}

// next is accept for a launch the test requires, told to do first.
func (f *fakeChromes) next(t *testing.T, first string) *fakeChrome {
	t.Helper()
	c := f.accept(t, 10*time.Second)
	if c == nil {
		t.Fatal("host browser was not launched")
	}
	c.do(first)
	return c
}

func (c *fakeChrome) do(cmd string) { _, _ = fmt.Fprintln(c.conn, cmd) }

// untilNavigate returns the CDP commands up to and including Page.navigate.
func (c *fakeChrome) untilNavigate(t *testing.T) []fakeEvent {
	t.Helper()
	var evs []fakeEvent
	deadline := time.After(10 * time.Second)
	for {
		select {
		case ev := <-c.events:
			evs = append(evs, ev)
			if ev.Method == "Page.navigate" {
				return evs
			}
		case <-deadline:
			t.Fatalf("no Page.navigate; got %+v", evs)
		}
	}
}

func (c *fakeChrome) requireGone(t *testing.T) {
	t.Helper()
	select {
	case <-c.gone:
	case <-time.After(5 * time.Second):
		t.Fatalf("host browser pid %d still running", c.PID)
	}
	if _, err := os.Stat(c.UserDir); !os.IsNotExist(err) {
		t.Fatalf("temp profile %s not removed: %v", c.UserDir, err)
	}
}

type logBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (l *logBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.Write(p)
}

func (l *logBuffer) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.String()
}

func (l *logBuffer) logger() *slog.Logger { return slog.New(slog.NewTextHandler(l, nil)) }

func (l *logBuffer) waitFor(t *testing.T, want string) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !strings.Contains(l.String(), want) {
		if time.Now().After(deadline) {
			t.Fatalf("log never contained %q:\n%s", want, l.String())
		}
		time.Sleep(5 * time.Millisecond)
	}
}
