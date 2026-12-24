package main

import (
	"strings"
	"testing"
)

func TestInvitationBoundary(t *testing.T) {
	const now = 1200
	for _, tt := range []struct {
		name                 string
		requestAt, approveAt int64
		revoke               bool
		want                 bool
	}{
		{"just before expiry", now + 298, now + 299, false, true},
		{"expired before scan", now + 300, now + 300, false, false},
		{"expired before approval", now + 1, now + 300, false, false},
		{"issuer lost permission", now + 1, now + 2, true, false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			db := DB{map[string]*Network{}, map[string]*Invitation{}, map[string]int64{}}
			owner, issuer, guest, network := random(), random(), random(), random()
			d := Device{Name: "guest", Port: 12345}
			net := &Network{ID: network, Owner: owner, Subnet: 2, Revision: 1, Members: map[string]Device{owner: {Invite: true}, issuer: {Invite: true}}, Boxes: map[string]string{}}
			db.Networks[network] = net
			do := func(r Request, id string, at int64) (any, error) {
				r.Network = network
				r.Nonce = random()
				r.Revision = net.Revision
				return db.update(r, id, at)
			}
			response, err := do(Request{Op: "invite"}, issuer, now)
			if err != nil {
				t.Fatal(err)
			}
			token := response.(map[string]any)["token"].(string)
			scan := Request{Op: "join", Device: d, Token: token}
			_, err = do(scan, guest, tt.requestAt)
			if tt.requestAt >= now+300 {
				if err == nil {
					t.Fatal("expired token accepted")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if _, err = do(scan, random(), tt.requestAt); err == nil {
				t.Fatal("token reused")
			}
			if tt.revoke {
				if _, err = do(Request{Op: "delegate", Target: issuer}, owner, tt.requestAt); err != nil {
					t.Fatal(err)
				}
			}
			approve := Request{Op: "approve", Target: guest, Token: digest([]byte(token)), Box: strings.Repeat("x", 200) + "...."}
			if _, err = do(approve, owner, tt.approveAt); err == nil {
				t.Fatal("non-issuer approved")
			}
			_, err = do(approve, issuer, tt.approveAt)
			_, member := net.Members[guest]
			if member != tt.want || (err == nil) != tt.want {
				t.Fatalf("approval: member=%v err=%v", member, err)
			}
		})
	}
}
