package mesh

import (
	"bytes"
	"encoding/base64"
	"testing"
)

func TestStaticPeers(t *testing.T) {
	key := func(n byte) string {
		return base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{n}, 32))
	}
	p := Peer{ID: "peer", IP: "10.203.0.2", PublicKey: key(2), Endpoint: "172.30.80.11:51820"}
	s := Snapshot{ID: "home", IP: "10.203.0.1", Peers: []Peer{p}}
	check := func() error { return s.Check("home", key(1), false) }
	if err := check(); err != nil {
		t.Fatal(err)
	}
	for _, endpoint := range []string{"", "0.0.0.0:51820", "10.203.0.1:51820", "172.30.80.11:0"} {
		s.Peers[0].Endpoint = endpoint
		if check() == nil {
			t.Fatalf("accepted invalid endpoint %q", endpoint)
		}
	}
	s.Peers = []Peer{p, p}
	if check() == nil {
		t.Fatal("accepted duplicate peer")
	}
	s.Peers = []Peer{p}
	s.Peers[0].PublicKey = key(1)
	if check() == nil {
		t.Fatal("accepted self as peer")
	}
	s.Peers[0] = p
	s.Tunnel = &Peer{IP: ControlIP, PublicKey: key(3), Endpoint: "192.0.2.1:51820"}
	if check() == nil {
		t.Fatal("accepted control tunnel in offline mode")
	}
}
