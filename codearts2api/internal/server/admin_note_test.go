package server

import (
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"codearts2api/internal/auth"
	"codearts2api/internal/pool"
)

func TestAdminSetNotePersists(t *testing.T) {
	state := filepath.Join(t.TempDir(), "state.json")
	a := &auth.Auth{UserID: "u-note", CloudDragonTok: "tok"}
	p, err := pool.New([]*auth.Auth{a}, pool.Config{}, state)
	if err != nil {
		t.Fatal(err)
	}
	h := NewHandler(Config{Pool: p})
	req := httptest.NewRequest(http.MethodPost, "/admin/api/accounts/note",
		strings.NewReader(`{"uid":"u-note","note":"测试备注 9750（13800138000）"}`))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	reloaded, err := pool.New([]*auth.Auth{a}, pool.Config{}, state)
	if err != nil {
		t.Fatal(err)
	}
	acct := reloaded.Get("u-note")
	if acct == nil || acct.Note != "测试备注 9750（13800138000）" {
		t.Fatalf("note not persisted: %#v", acct)
	}
	list := reloaded.List()
	if len(list) != 1 || list[0]["note"] != "测试备注 9750（13800138000）" {
		t.Fatalf("note missing from List: %#v", list)
	}
}
