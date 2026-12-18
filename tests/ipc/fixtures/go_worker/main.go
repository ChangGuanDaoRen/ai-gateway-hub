package main

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	protocolVersion     = 1
	maxFrameBytes       = 128 * 1024 * 1024
	maxHeaderBytes      = 1024 * 1024
	maxBodyBufferBytes  = 8 * 1024 * 1024
)

type Header struct {
	V          int            `json:"v"`
	ID         string         `json:"id"`
	Type       string         `json:"type"`
	Seq        *int           `json:"seq,omitempty"`
	Method     string         `json:"method,omitempty"`
	Path       string         `json:"path,omitempty"`
	Query      string         `json:"query,omitempty"`
	Headers    map[string]any `json:"headers,omitempty"`
	StatusCode int            `json:"statusCode,omitempty"`
	Reason     string         `json:"reason,omitempty"`
	Code       string         `json:"code,omitempty"`
	Message    string         `json:"message,omitempty"`
	Event      string         `json:"event,omitempty"`
	Data       any            `json:"data,omitempty"`
	Name       string         `json:"name,omitempty"`
	Version    string         `json:"version,omitempty"`
	PID        int            `json:"pid,omitempty"`
	Capabilities map[string]any `json:"capabilities,omitempty"`
	ProtocolVersion int       `json:"protocolVersion,omitempty"`
}

var outMu sync.Mutex

func writeFrame(header any, payload []byte) error {
	hb, err := json.Marshal(header)
	if err != nil {
		return err
	}
	if len(hb) > maxHeaderBytes {
		return fmt.Errorf("header too large")
	}
	frameLen := 4 + len(hb) + len(payload)
	if frameLen > maxFrameBytes {
		return fmt.Errorf("frame too large")
	}
	buf := make([]byte, 8+len(hb)+len(payload))
	binary.BigEndian.PutUint32(buf[0:4], uint32(frameLen))
	binary.BigEndian.PutUint32(buf[4:8], uint32(len(hb)))
	copy(buf[8:], hb)
	copy(buf[8+len(hb):], payload)
	outMu.Lock()
	defer outMu.Unlock()
	_, err = os.Stdout.Write(buf)
	return err
}

func readExact(r io.Reader, n int) ([]byte, error) {
	buf := make([]byte, n)
	_, err := io.ReadFull(r, buf)
	return buf, err
}

func readFrame() (*Header, []byte, error) {
	rawHead, err := readExact(os.Stdin, 8)
	if err != nil {
		return nil, nil, err
	}
	frameLen := binary.BigEndian.Uint32(rawHead[0:4])
	headerLen := binary.BigEndian.Uint32(rawHead[4:8])
	if frameLen < 4 || frameLen > maxFrameBytes || headerLen > frameLen-4 || headerLen > maxHeaderBytes {
		return nil, nil, fmt.Errorf("invalid frame length %d / header %d", frameLen, headerLen)
	}
	body, err := readExact(os.Stdin, int(frameLen-4))
	if err != nil {
		return nil, nil, err
	}
	var h Header
	if err := json.Unmarshal(body[:headerLen], &h); err != nil {
		return nil, nil, fmt.Errorf("bad json header: %w", err)
	}
	if h.V != protocolVersion || h.Type == "" || h.ID == "" {
		return nil, nil, fmt.Errorf("invalid header v=%d type=%q id=%q", h.V, h.Type, h.ID)
	}
	return &h, body[headerLen:], nil
}

type Body struct {
	mu       sync.Mutex
	cond     *sync.Cond
	chunks   [][]byte
	bytes    int
	ended    bool
	err      error
	cancelled bool
}

func newBody() *Body {
	b := &Body{}
	b.cond = sync.NewCond(&b.mu)
	return b
}

func (b *Body) push(p []byte) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.err != nil || b.ended {
		return
	}
	if b.bytes+len(p) > maxBodyBufferBytes {
		b.err = fmt.Errorf("request body buffer limit exceeded")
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

func (b *Body) end() {
	b.mu.Lock()
	b.ended = true
	b.cond.Broadcast()
	b.mu.Unlock()
}

func (b *Body) cancel() {
	b.mu.Lock()
	b.cancelled = true
	b.cond.Broadcast()
	b.mu.Unlock()
}

func (b *Body) next() ([]byte, bool, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for len(b.chunks) == 0 && !b.ended && b.err == nil && !b.cancelled {
		b.cond.Wait()
	}
	if b.cancelled {
		return nil, false, io.ErrUnexpectedEOF
	}
	if len(b.chunks) > 0 {
		c := b.chunks[0]
		b.chunks = b.chunks[1:]
		b.bytes -= len(c)
		b.cond.Broadcast()
		return c, false, nil
	}
	if b.err != nil {
		return nil, false, b.err
	}
	return nil, true, nil
}

type Request struct {
	runtime   *Runtime
	id        string
	method    string
	path      string
	query     string
	headers   map[string]any
	body      *Body
	cancelled atomic.Bool
	respMu    sync.Mutex
	started   bool
	ended     bool
	seq       int
}

func (r *Request) start(status int, headers map[string][]string) bool {
	r.respMu.Lock()
	defer r.respMu.Unlock()
	if r.cancelled.Load() || r.started || r.ended {
		return false
	}
	r.started = true
	h := Header{V: 1, ID: r.id, Type: "response.start", StatusCode: status, Headers: map[string]any{}}
	for k, v := range headers {
		h.Headers[k] = v
	}
	if err := writeFrame(h, nil); err != nil {
		log.Printf("write response.start: %v", err)
		return false
	}
	return true
}

func (r *Request) data(p []byte) bool {
	r.respMu.Lock()
	defer r.respMu.Unlock()
	if r.cancelled.Load() || !r.started || r.ended {
		return false
	}
	seq := r.seq
	r.seq++
	h := Header{V: 1, ID: r.id, Type: "response.data", Seq: &seq}
	if err := writeFrame(h, p); err != nil {
		log.Printf("write response.data: %v", err)
		return false
	}
	return true
}

func (r *Request) end() bool {
	r.respMu.Lock()
	defer r.respMu.Unlock()
	if r.ended || !r.started || r.cancelled.Load() {
		return false
	}
	r.ended = true
	seq := r.seq
	h := Header{V: 1, ID: r.id, Type: "response.end", Seq: &seq}
	if err := writeFrame(h, nil); err != nil {
		log.Printf("write response.end: %v", err)
		return false
	}
	return true
}

func (r *Request) sendJSON(status int, obj any) {
	b, _ := json.Marshal(obj)
	r.start(status, map[string][]string{
		"content-type":   {"application/json; charset=utf-8"},
		"content-length": {strconv.Itoa(len(b))},
	})
	if len(b) > 0 {
		r.data(b)
	}
	r.end()
}

func (r *Request) cancel() {
	if r.cancelled.Swap(true) {
		return
	}
	r.body.cancel()
}

type Runtime struct {
	name         string
	version      string
	maxConcurrent int
	mu           sync.Mutex
	requests     map[string]*Request
}

func (rt *Runtime) emitEvent(reqID, event string, data any) {
	if reqID == "" {
		reqID = "worker"
	}
	writeFrame(Header{V: 1, ID: reqID, Type: "worker.event", Event: event, Data: data}, nil)
}

func (rt *Runtime) emitError(reqID, code, msg string) {
	if reqID == "" {
		reqID = "worker"
	}
	writeFrame(Header{V: 1, ID: reqID, Type: "worker.error", Code: code, Message: msg}, nil)
}

func (rt *Runtime) run() {
	ready := Header{
		V: 1, ID: "worker", Type: "worker.ready",
		Name: rt.name, Version: rt.version, ProtocolVersion: protocolVersion,
		PID: os.Getpid(), Capabilities: map[string]any{"protocols": []string{"test"}, "fixture": "go"},
	}
	if err := writeFrame(ready, nil); err != nil {
		log.Printf("ready: %v", err)
		return
	}
	for {
		h, payload, err := readFrame()
		if err != nil {
			if err == io.EOF || strings.Contains(err.Error(), "EOF") {
				break
			}
			log.Printf("protocol error: %v", err)
			rt.emitError("worker", "FRAME_PROTOCOL_ERROR", err.Error())
			break
		}
		rt.dispatch(h, payload)
	}
	rt.mu.Lock()
	reqs := make([]*Request, 0, len(rt.requests))
	for _, r := range rt.requests {
		reqs = append(reqs, r)
	}
	rt.mu.Unlock()
	for _, r := range reqs {
		r.cancel()
	}
}

func (rt *Runtime) dispatch(h *Header, payload []byte) {
	switch h.Type {
	case "request.start":
		rt.mu.Lock()
		if len(rt.requests) >= rt.maxConcurrent {
			rt.mu.Unlock()
			req := &Request{runtime: rt, id: h.ID, body: newBody()}
			req.sendJSON(429, map[string]any{"error": map[string]any{"message": "too many concurrent requests", "code": "TOO_MANY_REQUESTS"}})
			return
		}
		req := &Request{
			runtime: rt, id: h.ID, method: h.Method, path: h.Path, query: h.Query,
			headers: h.Headers, body: newBody(),
		}
		rt.requests[h.ID] = req
		rt.mu.Unlock()
		go rt.handle(req)
	case "request.data":
		if r := rt.get(h.ID); r != nil {
			if h.Seq == nil || *h.Seq < 0 {
				r.body.push(nil)
				return
			}
			r.body.push(payload)
		}
	case "request.end":
		if r := rt.get(h.ID); r != nil {
			r.body.end()
		}
	case "cancel":
		if r := rt.get(h.ID); r != nil {
			r.cancel()
			rt.emitEvent(h.ID, "cancelled", map[string]any{"reason": h.Reason})
		}
	case "ping":
		writeFrame(Header{V: 1, ID: h.ID, Type: "pong"}, nil)
	default:
		rt.emitError(h.ID, "UNKNOWN_FRAME_TYPE", "unknown frame type "+h.Type)
	}
}

func (rt *Runtime) get(id string) *Request {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	return rt.requests[id]
}

func (rt *Runtime) finish(id string) {
	rt.mu.Lock()
	delete(rt.requests, id)
	rt.mu.Unlock()
}

func (rt *Runtime) handle(req *Request) {
	defer func() {
		if rec := recover(); rec != nil {
			log.Printf("handler panic for %s: %v", req.id, rec)
			if !req.cancelled.Load() {
				if !req.started {
					req.sendJSON(500, map[string]any{"error": map[string]any{"message": fmt.Sprint(rec), "code": "HANDLER_PANIC"}})
				} else {
					req.end()
				}
			}
		}
		if !req.cancelled.Load() && req.started && !req.ended {
			req.end()
		}
		rt.finish(req.id)
	}()
	u, _ := url.Parse(req.path)
	path := u.Path
	q := u.Query()
	switch path {
	case "/health":
		req.sendJSON(200, map[string]any{"ok": true, "worker": "go-fixture", "pid": os.Getpid()})
	case "/headers":
		body := readAll(req)
		req.sendJSON(200, map[string]any{"method": req.method, "path": req.path, "query": req.query, "headers": req.headers, "bodyLength": len(body)})
	case "/echo":
		h := sha256.New()
		total, chunks, maxChunk := 0, 0, 0
		for {
			c, eof, err := req.body.next()
			if err != nil {
				req.sendJSON(413, map[string]any{"error": map[string]any{"message": err.Error(), "code": "REQUEST_BODY_BUFFER_LIMIT"}})
				return
			}
			if eof {
				break
			}
			h.Write(c)
			total += len(c)
			chunks++
			if len(c) > maxChunk {
				maxChunk = len(c)
			}
		}
		req.sendJSON(200, map[string]any{"bytes": total, "chunks": chunks, "maxChunk": maxChunk, "sha256": hex.EncodeToString(h.Sum(nil)), "method": req.method})
	case "/stream":
		n, _ := strconv.Atoi(q.Get("chunks"))
		if n == 0 {
			n = 5
		}
		delay, _ := time.ParseDuration(q.Get("delay"))
		if delay == 0 {
			delay = 20 * time.Millisecond
		}
		req.start(200, map[string][]string{"content-type": {"text/event-stream"}, "cache-control": {"no-store"}})
		for i := 0; i < n; i++ {
			if req.cancelled.Load() {
				return
			}
			req.data([]byte(fmt.Sprintf("data: {\"seq\":%d}\n\n", i)))
			time.Sleep(delay)
		}
		req.data([]byte("data: [DONE]\n\n"))
		req.end()
	case "/big":
		size, _ := strconv.Atoi(q.Get("size"))
		if size == 0 {
			size = 1024 * 1024
		}
		chunkSize, _ := strconv.Atoi(q.Get("chunk"))
		if chunkSize == 0 {
			chunkSize = 65536
		}
		req.start(200, map[string][]string{"content-type": {"application/octet-stream"}, "content-length": {strconv.Itoa(size)}})
		block := make([]byte, 256)
		for i := range block {
			block[i] = byte(i)
		}
		sent := 0
		for sent < size {
			n := chunkSize
			if size-sent < n {
				n = size - sent
			}
			piece := make([]byte, n)
			for i := range piece {
				piece[i] = block[i%256]
			}
			if !req.data(piece) {
				return
			}
			sent += n
		}
		req.end()
	case "/upload":
		delay, _ := time.ParseDuration(q.Get("delay"))
		h := sha256.New()
		total, chunks := 0, 0
		for {
			c, eof, err := req.body.next()
			if err != nil {
				req.sendJSON(413, map[string]any{"error": map[string]any{"message": err.Error(), "code": "REQUEST_BODY_BUFFER_LIMIT"}})
				return
			}
			if eof {
				break
			}
			h.Write(c)
			total += len(c)
			chunks++
			if delay > 0 {
				time.Sleep(delay)
			}
		}
		req.sendJSON(200, map[string]any{"bytes": total, "chunks": chunks, "sha256": hex.EncodeToString(h.Sum(nil))})
	case "/cancel":
		req.start(200, map[string][]string{"content-type": {"text/event-stream"}})
		i := 0
		for !req.cancelled.Load() {
			req.data([]byte(fmt.Sprintf("data: tick %d\n\n", i)))
			i++
			time.Sleep(30 * time.Millisecond)
		}
	case "/crash":
		os.Exit(7)
	case "/crash-stream":
		req.start(200, map[string][]string{"content-type": {"text/event-stream"}})
		req.data([]byte("data: before-crash\n\n"))
		time.Sleep(50 * time.Millisecond)
		os.Exit(8)
	case "/delay":
		ms, _ := strconv.Atoi(q.Get("ms"))
		if ms == 0 {
			ms = 50
		}
		time.Sleep(time.Duration(ms) * time.Millisecond)
		req.sendJSON(200, map[string]any{"sleptMs": ms})
	default:
		req.sendJSON(404, map[string]any{"error": "not found", "path": path})
	}
}

func readAll(req *Request) []byte {
	var out []byte
	for {
		c, eof, err := req.body.next()
		if err != nil || eof {
			return out
		}
		out = append(out, c...)
	}
}

func main() {
	log.SetOutput(os.Stderr)
	name := flag.String("name", "go-fixture", "worker name")
	maxConc := flag.Int("max-concurrent", 64, "max concurrent requests")
	flag.Parse()
	rt := &Runtime{name: *name, version: "1.0.0", maxConcurrent: *maxConc, requests: map[string]*Request{}}
	rt.run()
}
