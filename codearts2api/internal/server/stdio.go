package server

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	stdioProtocolVersion = 1
	stdioMaxFrameBytes   = 128 * 1024 * 1024
	stdioMaxHeaderBytes  = 1024 * 1024
	stdioMaxBodyBuffer   = 8 * 1024 * 1024
	stdioMaxConcurrent   = 64
)

type stdioHeader struct {
	V               int            `json:"v"`
	ID              string         `json:"id"`
	Type            string         `json:"type"`
	Seq             *int           `json:"seq,omitempty"`
	Method          string         `json:"method,omitempty"`
	Path            string         `json:"path,omitempty"`
	Query           string         `json:"query,omitempty"`
	Headers         map[string]any `json:"headers,omitempty"`
	StatusCode      int            `json:"statusCode,omitempty"`
	Reason          string         `json:"reason,omitempty"`
	Code            string         `json:"code,omitempty"`
	Message         string         `json:"message,omitempty"`
	Event           string         `json:"event,omitempty"`
	Data            any            `json:"data,omitempty"`
	Name            string         `json:"name,omitempty"`
	Version         string         `json:"version,omitempty"`
	PID             int            `json:"pid,omitempty"`
	ProtocolVersion int            `json:"protocolVersion,omitempty"`
	Capabilities    map[string]any `json:"capabilities,omitempty"`
}

type stdioWriter struct {
	mu  sync.Mutex
	out io.Writer
}

func (w *stdioWriter) write(header any, payload []byte) error {
	hb, err := json.Marshal(header)
	if err != nil {
		return err
	}
	if len(hb) > stdioMaxHeaderBytes {
		return fmt.Errorf("header too large")
	}
	frameLen := 4 + len(hb) + len(payload)
	if frameLen > stdioMaxFrameBytes {
		return fmt.Errorf("frame too large")
	}
	buf := make([]byte, 8+len(hb)+len(payload))
	binary.BigEndian.PutUint32(buf[0:4], uint32(frameLen))
	binary.BigEndian.PutUint32(buf[4:8], uint32(len(hb)))
	copy(buf[8:], hb)
	copy(buf[8+len(hb):], payload)
	w.mu.Lock()
	defer w.mu.Unlock()
	_, err = w.out.Write(buf)
	return err
}

func readStdioFrame(r *bufio.Reader) (*stdioHeader, []byte, error) {
	head := make([]byte, 8)
	if _, err := io.ReadFull(r, head); err != nil {
		return nil, nil, err
	}
	frameLen := binary.BigEndian.Uint32(head[0:4])
	headerLen := binary.BigEndian.Uint32(head[4:8])
	if frameLen < 4 || frameLen > stdioMaxFrameBytes {
		return nil, nil, fmt.Errorf("invalid frame length %d", frameLen)
	}
	if headerLen > frameLen-4 || headerLen > stdioMaxHeaderBytes {
		return nil, nil, fmt.Errorf("invalid header length %d", headerLen)
	}
	body := make([]byte, int(frameLen-4))
	if _, err := io.ReadFull(r, body); err != nil {
		return nil, nil, err
	}
	var h stdioHeader
	if err := json.Unmarshal(body[:headerLen], &h); err != nil {
		return nil, nil, fmt.Errorf("invalid JSON header: %w", err)
	}
	if h.V != stdioProtocolVersion {
		return nil, nil, fmt.Errorf("unsupported protocol version %d", h.V)
	}
	if h.Type == "" || h.ID == "" {
		return nil, nil, fmt.Errorf("header requires type and id")
	}
	return &h, body[headerLen:], nil
}

func headerValues(v any) []string {
	switch x := v.(type) {
	case string:
		return []string{x}
	case []any:
		out := make([]string, 0, len(x))
		for _, item := range x {
			if s, ok := item.(string); ok {
				out = append(out, s)
			}
		}
		return out
	case []string:
		return x
	case nil:
		return nil
	default:
		return []string{fmt.Sprint(x)}
	}
}

func stdioRequestHeaders(in map[string]any) http.Header {
	h := http.Header{}
	for k, v := range in {
		for _, s := range headerValues(v) {
			h.Add(k, s)
		}
	}
	return h
}

func stdioHeadersJSON(h http.Header) map[string]any {
	out := map[string]any{}
	for k, vals := range h {
		cp := append([]string(nil), vals...)
		out[strings.ToLower(k)] = cp
	}
	return out
}

// stdioBody is a bounded streaming request body fed by IPC request.data frames.
type stdioBody struct {
	mu        sync.Mutex
	cond      *sync.Cond
	chunks    [][]byte
	bytes     int
	ended     bool
	failed    error
	closed    bool
	onClose   func()
}

func newStdioBody() *stdioBody {
	b := &stdioBody{}
	b.cond = sync.NewCond(&b.mu)
	return b
}

func (b *stdioBody) push(p []byte) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.ended || b.closed || b.failed != nil {
		return
	}
	if b.bytes+len(p) > stdioMaxBodyBuffer {
		b.failed = errors.New("request body buffer limit exceeded")
		b.chunks = nil
		b.bytes = 0
		b.cond.Broadcast()
		return
	}
	cp := append([]byte(nil), p...)
	b.chunks = append(b.chunks, cp)
	b.bytes += len(cp)
	b.cond.Broadcast()
}

func (b *stdioBody) finish() {
	b.mu.Lock()
	b.ended = true
	b.cond.Broadcast()
	b.mu.Unlock()
}

func (b *stdioBody) fail(err error) {
	b.mu.Lock()
	if b.failed == nil {
		b.failed = err
	}
	b.cond.Broadcast()
	b.mu.Unlock()
}

func (b *stdioBody) Read(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for len(b.chunks) == 0 && !b.ended && !b.closed && b.failed == nil {
		b.cond.Wait()
	}
	if b.closed {
		return 0, io.ErrClosedPipe
	}
	if len(b.chunks) > 0 {
		c := b.chunks[0]
		n := copy(p, c)
		if n == len(c) {
			b.chunks = b.chunks[1:]
		} else {
			b.chunks[0] = c[n:]
		}
		b.bytes -= n
		b.cond.Broadcast()
		return n, nil
	}
	if b.failed != nil {
		return 0, b.failed
	}
	return 0, io.EOF
}

func (b *stdioBody) Close() error {
	b.mu.Lock()
	if !b.closed {
		b.closed = true
		b.cond.Broadcast()
	}
	cb := b.onClose
	b.mu.Unlock()
	if cb != nil {
		cb()
	}
	return nil
}

type stdioRequestState struct {
	id      string
	req     *http.Request
	cancel  context.CancelFunc
	body    *stdioBody
	lastSeq int
	respSeq int
	writer  *stdioResponseWriter
	done    chan struct{}
	once    sync.Once
}

type stdioResponseWriter struct {
	state       *stdioRequestState
	ipc         *stdioWriter
	mu          sync.Mutex
	header      http.Header
	status      int
	wroteHeader bool
	finished    bool
}

func (w *stdioResponseWriter) Header() http.Header { return w.header }

func (w *stdioResponseWriter) WriteHeader(code int) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.wroteHeader || w.finished {
		return
	}
	w.wroteHeader = true
	w.status = code
	h := stdioHeader{
		V: 1, ID: w.state.id, Type: "response.start",
		StatusCode: code, Headers: stdioHeadersJSON(w.header),
	}
	if err := w.ipc.write(h, nil); err != nil {
		w.finished = true
	}
}

func (w *stdioResponseWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.finished {
		return 0, io.ErrClosedPipe
	}
	if !w.wroteHeader {
		w.wroteHeader = true
		w.status = http.StatusOK
		h := stdioHeader{
			V: 1, ID: w.state.id, Type: "response.start",
			StatusCode: http.StatusOK, Headers: stdioHeadersJSON(w.header),
		}
		if err := w.ipc.write(h, nil); err != nil {
			w.finished = true
			return 0, err
		}
	}
	// Sequence number for response.data.
	seq := w.state.respSeq
	w.state.respSeq++
	payload := append([]byte(nil), p...)
	h := stdioHeader{V: 1, ID: w.state.id, Type: "response.data", Seq: &seq}
	if err := w.ipc.write(h, payload); err != nil {
		w.finished = true
		return 0, err
	}
	return len(p), nil
}

func (w *stdioResponseWriter) Flush() {
	w.mu.Lock()
	if !w.wroteHeader && !w.finished {
		// Ensure response.start is emitted before an empty flush.
		w.mu.Unlock()
		w.WriteHeader(http.StatusOK)
		return
	}
	w.mu.Unlock()
	// Each Write is already sent as an individual frame immediately.
}

func (w *stdioResponseWriter) finish() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.finished {
		return
	}
	if !w.wroteHeader {
		w.wroteHeader = true
		w.status = http.StatusOK
		h := stdioHeader{V: 1, ID: w.state.id, Type: "response.start", StatusCode: http.StatusOK, Headers: stdioHeadersJSON(w.header)}
		_ = w.ipc.write(h, nil)
	}
	w.finished = true
	seq := w.state.respSeq
	h := stdioHeader{V: 1, ID: w.state.id, Type: "response.end", Seq: &seq}
	_ = w.ipc.write(h, nil)
}

// ServeStdio runs the original HTTP Handler without binding any TCP listener.
func ServeStdio(ctx context.Context, h *Handler, in io.Reader, out io.Writer) error {
	ipc := &stdioWriter{out: out}
	reader := bufio.NewReaderSize(in, 64*1024)
	var mu sync.Mutex
	requests := map[string]*stdioRequestState{}
	send := func(header any, payload []byte) error { return ipc.write(header, payload) }
	emitError := func(id, code, msg string) {
		if id == "" {
			id = "worker"
		}
		_ = send(stdioHeader{V: 1, ID: id, Type: "worker.error", Code: code, Message: msg}, nil)
	}
	ready := stdioHeader{
		V: 1, ID: "worker", Type: "worker.ready",
		Name: "codearts2api", Version: "4047d1f", ProtocolVersion: stdioProtocolVersion,
		PID: os.Getpid(),
		Capabilities: map[string]any{
			"protocols": []string{"chat.completions"},
			"health":    "/healthz",
		},
	}
	if err := send(ready, nil); err != nil {
		return err
	}
	done := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			mu.Lock()
			for _, st := range requests {
				st.cancel()
				st.body.fail(context.Canceled)
			}
			mu.Unlock()
			_ = os.Stdin.Close()
		case <-done:
		}
	}()
	defer close(done)
	for {
		hdr, payload, err := readStdioFrame(reader)
		if err != nil {
			if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
				break
			}
			emitError("worker", "FRAME_PROTOCOL_ERROR", err.Error())
			return err
		}
		switch hdr.Type {
		case "request.start":
			mu.Lock()
			if len(requests) >= stdioMaxConcurrent {
				mu.Unlock()
				seq := 0
				body := []byte(`{"error":{"message":"too many concurrent requests","code":"TOO_MANY_REQUESTS"}}`)
				_ = send(stdioHeader{V: 1, ID: hdr.ID, Type: "response.start", StatusCode: 429, Headers: map[string]any{"content-type": []string{"application/json; charset=utf-8"}}}, nil)
				_ = send(stdioHeader{V: 1, ID: hdr.ID, Type: "response.data", Seq: &seq}, body)
				_ = send(stdioHeader{V: 1, ID: hdr.ID, Type: "response.end"}, nil)
				continue
			}
			reqCtx, cancel := context.WithCancel(ctx)
			body := newStdioBody()
			u := &url.URL{Path: hdr.Path, RawQuery: hdr.Query}
			req := &http.Request{
				Method: hdr.Method, URL: u, Proto: "HTTP/1.1", ProtoMajor: 1, ProtoMinor: 1,
				Header: stdioRequestHeaders(hdr.Headers), Body: body,
				Host: "127.0.0.1:18787", RemoteAddr: "127.0.0.1:0",
				RequestURI: u.RequestURI(),
			}
			req = req.WithContext(reqCtx)
			if cl := req.Header.Get("Content-Length"); cl != "" {
				if n, err := strconv.ParseInt(cl, 10, 64); err == nil {
					req.ContentLength = n
				}
			}
			st := &stdioRequestState{id: hdr.ID, req: req, cancel: cancel, body: body, lastSeq: -1, done: make(chan struct{})}
			st.writer = &stdioResponseWriter{state: st, ipc: ipc, header: http.Header{}}
			requests[hdr.ID] = st
			mu.Unlock()
			go func(st *stdioRequestState) {
				defer func() {
					if rec := recover(); rec != nil {
						if !st.writer.wroteHeader {
							st.writer.Header().Set("Content-Type", "application/json; charset=utf-8")
							st.writer.WriteHeader(500)
							_, _ = st.writer.Write([]byte(fmt.Sprintf(`{"error":{"message":"handler panic: %v","code":"HANDLER_PANIC"}}`, rec)))
						}
						st.writer.finish()
					}
					st.cancel()
					st.body.Close()
					mu.Lock()
					delete(requests, st.id)
					mu.Unlock()
					close(st.done)
				}()
				h.ServeHTTP(st.writer, st.req)
				st.writer.finish()
			}(st)
		case "request.data":
			mu.Lock()
			st := requests[hdr.ID]
			mu.Unlock()
			if st == nil {
				continue
			}
			seq := 0
			if hdr.Seq != nil {
				seq = *hdr.Seq
			}
			if seq <= st.lastSeq {
				st.body.fail(fmt.Errorf("request.data out of order"))
				continue
			}
			if seq != st.lastSeq+1 {
				st.body.fail(fmt.Errorf("request.data seq gap"))
				continue
			}
			st.lastSeq = seq
			st.body.push(payload)
		case "request.end":
			mu.Lock()
			st := requests[hdr.ID]
			mu.Unlock()
			if st != nil {
				st.body.finish()
			}
		case "cancel":
			mu.Lock()
			st := requests[hdr.ID]
			mu.Unlock()
			if st != nil {
				st.cancel()
				st.body.fail(context.Canceled)
				_ = send(stdioHeader{V: 1, ID: hdr.ID, Type: "worker.event", Event: "cancelled", Data: map[string]any{"reason": hdr.Reason}}, nil)
			}
		case "ping":
			_ = send(stdioHeader{V: 1, ID: hdr.ID, Type: "pong"}, nil)
		default:
			emitError(hdr.ID, "UNKNOWN_FRAME_TYPE", "unknown frame type "+hdr.Type)
		}
	}
	mu.Lock()
	for _, st := range requests {
		st.cancel()
		st.body.fail(context.Canceled)
	}
	mu.Unlock()
	// Wait briefly for handlers to unwind.
	deadline := time.Now().Add(1 * time.Second)
	mu.Lock()
	remaining := make([]*stdioRequestState, 0, len(requests))
	for _, st := range requests {
		remaining = append(remaining, st)
	}
	mu.Unlock()
	for _, st := range remaining {
		left := time.Until(deadline)
		if left <= 0 {
			break
		}
		select {
		case <-st.done:
		case <-time.After(left):
		}
	}
	return nil
}

var _ http.Flusher = (*stdioResponseWriter)(nil)
