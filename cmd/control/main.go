package main

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/crli-idea/ICTP2P/internal/mesh"
)

type observer interface {
	Observe(mesh.Peer) error
	Endpoints() (map[string]string, error)
}

type registry struct {
	mu      sync.Mutex
	path    string
	members map[string]mesh.Member
	pins    map[string]string
	seen    map[string]time.Time
	tunnel  mesh.Peer
	wg      observer
}

func load(dir string, members map[string]mesh.Member, tunnel mesh.Peer, wg observer) (*registry, error) {
	if err := mesh.CheckMembers(members); err != nil {
		return nil, err
	}
	r := &registry{path: filepath.Join(dir, "pins.json"), members: members, pins: map[string]string{}, seen: map[string]time.Time{}, tunnel: tunnel, wg: wg}
	b, err := os.ReadFile(r.path)
	if errors.Is(err, os.ErrNotExist) {
		return r, nil
	}
	if err != nil {
		return nil, err
	}
	if err = json.Unmarshal(b, &r.pins); err != nil || r.pins == nil {
		return nil, errors.New("invalid pins file")
	}
	used := map[string]bool{tunnel.PublicKey: true}
	for id, k := range r.pins {
		if !mesh.ValidID(id) || !mesh.ValidKey(k) || used[k] {
			return nil, errors.New("invalid or duplicate key in pins file")
		}
		used[k] = true
	}
	return r, nil
}

func (r *registry) join(w http.ResponseWriter, req *http.Request) {
	var j mesh.Join
	dec := json.NewDecoder(http.MaxBytesReader(w, req.Body, 4096))
	dec.DisallowUnknownFields()
	if dec.Decode(&j) != nil || dec.Decode(new(any)) != io.EOF {
		http.Error(w, "invalid registration", 400)
		return
	}
	m, ok := r.members[j.ID]
	if !ok || subtle.ConstantTimeCompare([]byte(req.Header.Get("Authorization")), []byte("Bearer "+m.Token)) != 1 {
		http.Error(w, "invalid device credential", 401)
		return
	}
	if !mesh.ValidKey(j.PublicKey) || j.PublicKey == r.tunnel.PublicKey {
		http.Error(w, "invalid public key", 400)
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if pinned := r.pins[j.ID]; pinned != "" && pinned != j.PublicKey {
		http.Error(w, "device key conflict", 409)
		return
	}
	for id, k := range r.pins {
		if id != j.ID && k == j.PublicKey {
			http.Error(w, "device key conflict", 409)
			return
		}
	}
	if r.pins[j.ID] == "" {
		r.pins[j.ID] = j.PublicKey
		b, _ := json.Marshal(r.pins)
		err := os.WriteFile(r.path+".new", b, 0600)
		if err == nil {
			err = os.Rename(r.path+".new", r.path)
		}
		if err != nil {
			delete(r.pins, j.ID)
			http.Error(w, "cannot persist key", 503)
			return
		}
	}
	if err := r.wg.Observe(mesh.Peer{ID: j.ID, IP: m.IP, PublicKey: j.PublicKey}); err != nil {
		http.Error(w, "registration failed", 503)
		return
	}
	endpoints, err := r.wg.Endpoints()
	if err != nil {
		http.Error(w, "discovery unavailable", 503)
		return
	}
	r.seen[j.ID] = time.Now()
	s := mesh.Snapshot{ID: j.ID, IP: m.IP, Tunnel: &r.tunnel, Peers: []mesh.Peer{}}
	for id, t := range r.seen {
		key := r.pins[id]
		if id == j.ID || time.Since(t) > 30*time.Second || r.members[id].Group != m.Group || endpoints[key] == "" {
			continue
		}
		s.Peers = append(s.Peers, mesh.Peer{ID: id, IP: r.members[id].IP, PublicKey: key, Endpoint: endpoints[key]})
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(s)
}

func serve() error {
	dir := flag.String("data", "/data", "private state directory")
	listen := flag.String("listen", ":8791", "registration address")
	cert := flag.String("cert", "", "TLS certificate")
	key := flag.String("key", "", "TLS private key")
	lab := flag.Bool("lab-http", false, "allow HTTP only in an isolated test network")
	flag.Parse()
	if !*lab && (*cert == "" || *key == "") {
		return errors.New("provide -cert and -key for HTTPS")
	}
	var members map[string]mesh.Member
	if json.Unmarshal([]byte(os.Getenv("ICTP_CONTROL_MEMBERS")), &members) != nil {
		return errors.New("invalid ICTP_CONTROL_MEMBERS")
	}
	endpoint := os.Getenv("ICTP_CONTROL_WG_ENDPOINT")
	if !mesh.ValidEndpoint(endpoint) {
		return errors.New("provide ICTP_CONTROL_WG_ENDPOINT as IPv4:port")
	}
	pub, err := mesh.Identity(*dir)
	if err != nil {
		return err
	}
	d, err := mesh.Open(*dir, mesh.ControlIP)
	if err != nil {
		return err
	}
	defer d.Close()
	r, err := load(*dir, members, mesh.Peer{IP: mesh.ControlIP, Endpoint: endpoint, PublicKey: pub}, d)
	if err != nil {
		return err
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/join", r.join)
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte(`{"ok":true}`)) })
	server := &http.Server{Addr: *listen, Handler: mux, ReadTimeout: 10 * time.Second, WriteTimeout: 15 * time.Second, IdleTimeout: 30 * time.Second}
	log.Printf("Control ready for %d pre-approved devices", len(members))
	if *lab {
		return server.ListenAndServe()
	}
	return server.ListenAndServeTLS(*cert, *key)
}
func main() {
	if err := serve(); err != nil {
		log.Fatal(err)
	}
}
