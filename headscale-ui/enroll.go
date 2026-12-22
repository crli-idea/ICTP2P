package hscontrol

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"net/http"
	"slices"
	"time"

	"golang.org/x/crypto/ssh"
)

// One short-lived invitation per selected device. Only the authenticated
// administrator can create one or approve the submitted key.
type caInvite struct {
	Binding string
	Hash    [32]byte
	Expires time.Time
	Public  string
	Pending *caPending
}

type caPending struct {
	ID          string    `json:"id"`
	Fingerprint string    `json:"fingerprint"`
	Expires     time.Time `json:"expires"`
}

func (ca *consoleCA) pruneInvites(nodes map[string]caDevice) {
	for id, inv := range ca.invites {
		if nodes[id].Binding != inv.Binding || !time.Now().Before(inv.Expires) {
			delete(ca.invites, id)
		}
	}
}

// A successful approval continues through the existing atomic binding path.
func (ca *consoleCA) registration(w http.ResponseWriter, a *caAction, nodes map[string]caDevice, s caStore) bool {
	src := nodes[a.Source]
	inv := ca.invites[a.Source]
	if src.ID == "" || s.Devices[src.ID].Binding != s.known(src).Binding {
		caError(w, 400, "设备已移除或身份已改变。")
		return true
	}
	if a.Action == "invite" {
		if inv.Pending != nil {
			caError(w, 409, "请先处理该设备的公钥申请。")
			return true
		}
		if ca.invites == nil {
			ca.invites = make(map[string]caInvite)
		}
		code := rand.Text()
		expiry := time.Now().Add(10 * time.Minute)
		ca.invites[src.ID] = caInvite{Binding: src.Binding, Hash: sha256.Sum256([]byte(code)), Expires: expiry}
		caReply(w, 200, map[string]any{"code": code, "expires": expiry})
		return true
	}
	if inv.Pending == nil || a.Request != inv.Pending.ID {
		caError(w, 409, "申请已处理或已过期，请刷新。")
		return true
	}
	if a.Action == "reject" {
		delete(ca.invites, src.ID)
		caReply(w, 200, map[string]bool{"rejected": true})
		return true
	}
	a.Action, a.Public = "bind", inv.Public
	return false
}

func (ca *consoleCA) enroll(w http.ResponseWriter, r *http.Request) {
	var body struct {
		caRequest
		Code string `json:"code"`
	}
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&body) != nil || len(body.Code) < 20 {
		caError(w, 400, "invalid request")
		return
	}
	pub, ok := body.verifyProof(time.Now().Unix(), "ictp-ssh-enroll-v1\n"+body.Code+"\n"+body.IP)
	if !ok {
		caError(w, 401, "invalid signature or clock skew")
		return
	}
	hash := sha256.Sum256([]byte(body.Code))
	ca.mu.Lock()
	defer ca.mu.Unlock()
	nodes := ca.nodes()
	ca.pruneInvites(nodes)
	for id, inv := range ca.invites {
		src := nodes[id]
		if inv.Pending != nil || inv.Hash != hash || !src.Online || !slices.Contains(src.IPs, body.IP) {
			continue
		}
		s, err := ca.load()
		if err != nil {
			caError(w, 503, "issuer unavailable")
			return
		}
		if key := s.known(src).Client; key != "" {
			if key != body.Public {
				caError(w, 409, "different key already registered")
				return
			}
			delete(ca.invites, id)
			caReply(w, 200, map[string]bool{"registered": true})
			return
		}
		inv.Hash = [32]byte{}
		inv.Public = body.Public
		inv.Expires = time.Now().Add(10 * time.Minute)
		inv.Pending = &caPending{ID: rand.Text(), Fingerprint: ssh.FingerprintSHA256(pub), Expires: inv.Expires}
		ca.invites[id] = inv
		caReply(w, 200, map[string]bool{"registered": false})
		return
	}
	caError(w, 403, "invalid invitation or device offline")
}

func (ca *consoleCA) duplicate(req caRequest, now int64) bool {
	for nonce, expiry := range ca.seen {
		if expiry < now {
			delete(ca.seen, nonce)
		}
	}
	_, used := ca.seen[req.Nonce]
	return used || len(ca.seen) >= 4096
}

func (ca *consoleCA) targets(w http.ResponseWriter, r *http.Request) {
	var req caRequest
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&req) != nil {
		caError(w, 400, "invalid request")
		return
	}
	now := time.Now().Unix()
	if _, ok := req.verifyProof(now, "ictp-ssh-targets-v1"); !ok {
		caError(w, 401, "invalid signature or clock skew")
		return
	}
	ca.mu.Lock()
	defer ca.mu.Unlock()
	if ca.duplicate(req, now) {
		caError(w, 429, "duplicate request or busy")
		return
	}
	s, err := ca.load()
	if err != nil {
		caError(w, 503, "issuer unavailable")
		return
	}
	nodes := ca.nodes()
	for id, src := range nodes {
		if !src.Online || s.known(src).Client != req.Public {
			continue
		}
		targets := []string{}
		for _, grant := range s.Grants {
			dst := nodes[grant.Target]
			if grant.Source != id || len(s.known(dst).Seed) == 0 {
				continue
			}
			for _, ip := range dst.IPs {
				targets = append(targets, grant.User+"@"+ip)
			}
		}
		ca.seen[req.Nonce] = req.Time + 60
		caReply(w, 200, map[string]any{"targets": targets})
		return
	}
	caError(w, 403, "device offline or unregistered")
}
