package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/crli-idea/ICTP2P/internal/mesh"
)

type endpoints map[string]string

func (e endpoints) Observe(mesh.Peer) error               { return nil }
func (e endpoints) Endpoints() (map[string]string, error) { return e, nil }
func key(i byte) string                                   { return base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{i}, 32)) }

func TestEnrollment(t *testing.T) {
	dir := t.TempDir()
	devices := map[string]mesh.Member{
		"a": {IP: "10.203.0.1", Group: "team", Token: "lab-token-device-a"},
		"b": {IP: "10.203.0.2", Group: "team", Token: "lab-token-device-b"},
		"c": {IP: "10.203.0.3", Group: "other", Token: "lab-token-device-c"},
	}
	seen := endpoints{}
	tunnel := mesh.Peer{IP: mesh.ControlIP, PublicKey: key(4), Endpoint: "192.0.2.1:51820"}
	open := func() *registry {
		r, err := load(dir, devices, tunnel, seen)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	r := open()
	join := func(id, token, public string, status int) []mesh.Peer {
		t.Helper()
		body, _ := json.Marshal(mesh.Join{ID: id, PublicKey: public})
		req := httptest.NewRequest(http.MethodPost, "/api/join", bytes.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+token)
		w := httptest.NewRecorder()
		r.join(w, req)
		if w.Code != status {
			t.Fatalf("HTTP %d, wanted %d", w.Code, status)
		}
		var s mesh.Snapshot
		if status == 200 {
			if err := json.Unmarshal(w.Body.Bytes(), &s); err != nil {
				t.Fatal(err)
			}
			if err := s.Check(id, public, true); err != nil {
				t.Fatal(err)
			}
		}
		return s.Peers
	}
	join("a", devices["b"].Token, key(1), 401)
	join("a", devices["a"].Token, key(1), 200)
	join("b", devices["b"].Token, key(1), 409)
	if len(join("b", devices["b"].Token, key(2), 200)) != 0 {
		t.Fatal("published an unobserved endpoint")
	}
	seen[key(1)] = "192.0.2.9:5001"
	if len(join("c", devices["c"].Token, key(3), 200)) != 0 {
		t.Fatal("cross-group discovery")
	}
	p := join("b", devices["b"].Token, key(2), 200)
	if len(p) != 1 || p[0].Endpoint != seen[key(1)] {
		t.Fatal("peer missing")
	}
	r.seen["a"] = time.Now().Add(-time.Minute)
	if len(join("b", devices["b"].Token, key(2), 200)) != 0 {
		t.Fatal("expired peer published")
	}
	r = open()
	join("a", devices["a"].Token, key(5), 409)
	join("a", devices["a"].Token, key(1), 200)
}
