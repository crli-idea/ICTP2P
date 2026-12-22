package hscontrol

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/juanfont/headscale/hscontrol/types"
	"github.com/rs/zerolog/log"
	"golang.org/x/crypto/ssh"
)

// A target trusts only its own issuer. Two machines with the same local
// username therefore cannot accept each other's certificates.
type caDevice struct {
	ID      string     `json:"id"`
	Name    string     `json:"name"`
	IPs     []string   `json:"ips"`
	Binding string     `json:"-"`
	Online  bool       `json:"online"`
	Stale   bool       `json:"stale,omitempty"`
	Pending *caPending `json:"pending,omitempty"`
	Client  string     `json:"client,omitempty"`
	Issuer  string     `json:"issuer,omitempty"`
}

type caEntry struct {
	Binding string `json:"binding"`
	Client  string `json:"client,omitempty"`
	Seed    []byte `json:"seed,omitempty"`
}

type caGrant struct {
	Source string `json:"source"`
	Target string `json:"target"`
	User   string `json:"user"`
}

type caStore struct {
	Devices map[string]caEntry `json:"devices"`
	Grants  []caGrant          `json:"grants"`
}

type consoleCA struct {
	mu       sync.Mutex
	dir      string
	nodes    func() map[string]caDevice
	seen     map[string]int64
	invites  map[string]caInvite
	webNode  func(string) (caDevice, string)
	webOwner func(string) bool
}

func newConsoleCA(h *Headscale) *consoleCA {
	return &consoleCA{
		dir:  filepath.Join(filepath.Dir(h.cfg.NoisePrivateKeyPath), "ictp-ssh"),
		seen: make(map[string]int64),
		webOwner: func(source string) bool {
			id, err := strconv.ParseUint(strings.TrimPrefix(source, "web:"), 10, 64)
			if err != nil || id == 0 || source != "web:"+strconv.FormatUint(id, 10) {
				return false
			}
			u, err := h.state.GetUserByID(types.UserID(id))
			return err == nil && u != nil
		},
		webNode: func(keyID string) (caDevice, string) {
			for _, n := range h.state.ListNodes().All() {
				if !n.IsEphemeral() || !n.Online() || n.IsExpired() || n.MachineKey().IsZero() || n.IsTagged() {
					continue
				}
				k := n.AuthKey()
				if k.Reusable() || strconv.FormatUint(k.ID(), 10) != keyID || !k.Expiration().Valid() || !k.Expiration().Get().After(time.Now()) || !k.CreatedAt().Valid() || time.Since(k.CreatedAt().Get()) > 3*time.Minute {
					continue
				}
				return caDevice{ID: n.ID().String(), IPs: n.IPsAsString(), Online: true}, fmt.Sprintf("web:%d", n.TypedUserID())
			}
			return caDevice{}, ""
		},
		nodes: func() map[string]caDevice {
			devices := make(map[string]caDevice)
			for _, node := range h.state.ListNodes().All() {
				if node.IsEphemeral() || node.IsExpired() || node.MachineKey().IsZero() {
					continue
				}
				id := node.ID().String()
				devices[id] = caDevice{
					ID: id, Name: node.GivenName(), IPs: node.IPsAsString(),
					Online:  node.Online(),
					Binding: fmt.Sprintf("%s/%d/%s", node.MachineKey(), node.TypedUserID(), strings.Join(node.Tags().AsSlice(), ",")),
				}
			}
			return devices
		},
	}
}

func (ca *consoleCA) load() (caStore, error) {
	s := caStore{Devices: make(map[string]caEntry), Grants: []caGrant{}}
	b, err := os.ReadFile(filepath.Join(ca.dir, "authority.json"))
	if errors.Is(err, os.ErrNotExist) {
		return s, nil
	}
	if err != nil {
		return s, err
	}
	if err := json.Unmarshal(b, &s); err != nil || s.Devices == nil {
		return s, errors.New("invalid authority state")
	}
	for _, e := range s.Devices {
		if len(e.Seed) != 0 && len(e.Seed) != ed25519.SeedSize {
			return s, errors.New("invalid signing key")
		}
	}
	return s, nil
}

func (ca *consoleCA) save(s caStore) error {
	if err := os.MkdirAll(ca.dir, 0700); err != nil {
		return err
	}
	f, err := os.CreateTemp(ca.dir, ".authority-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	err = json.NewEncoder(f).Encode(s)
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil || closeErr != nil {
		return errors.Join(err, closeErr)
	}
	return os.Rename(f.Name(), filepath.Join(ca.dir, "authority.json"))
}

func caReply(w http.ResponseWriter, status int, data any) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(data)
}

func caError(w http.ResponseWriter, status int, msg string) {
	caReply(w, status, map[string]string{"message": msg})
}

func clientKey(line string) (ssh.PublicKey, error) {
	line = strings.TrimSpace(line)
	if strings.ContainsAny(line, "\r\n") {
		return nil, errors.New("expected one line")
	}
	key, _, opts, rest, err := ssh.ParseAuthorizedKey([]byte(line))
	if err != nil || len(opts) != 0 || len(bytes.TrimSpace(rest)) != 0 || key.Type() != ssh.KeyAlgoED25519 {
		return nil, errors.New("expected one Ed25519 public key")
	}
	return key, nil
}

func (s caStore) known(d caDevice) caEntry {
	entry := s.Devices[d.ID]
	if d.Binding == "" || entry.Binding != d.Binding {
		return caEntry{}
	}
	return entry
}

var caUsername = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$`)

type caAction struct {
	caGrant
	Action  string `json:"action"`
	Public  string `json:"public"`
	Request string `json:"request"`
}

func (s *caStore) update(a caAction, nodes map[string]caDevice) string {
	src, dst := nodes[a.Source], nodes[a.Target]
	client, issuer := s.known(src), s.known(dst)
	switch a.Action {
	case "reset":
		if entry, ok := s.Devices[a.Target]; !ok || entry.Binding == dst.Binding {
			return "设备身份已更新，请刷新。"
		}
		delete(s.Devices, a.Target)
		s.Grants = slices.DeleteFunc(s.Grants, func(g caGrant) bool {
			return g.Source == a.Target || g.Target == a.Target
		})
	case "trust":
		if dst.ID == "" || len(issuer.Seed) != 0 || s.Devices[dst.ID].Binding != issuer.Binding {
			return "目标设备无效或已配置，请刷新。"
		}
		_, private, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			return "创建签发密钥失败。"
		}
		issuer.Seed, issuer.Binding = private.Seed(), dst.Binding
		s.Devices[dst.ID] = issuer
	case "bind":
		pub, err := clientKey(a.Public)
		if err != nil || src.ID == "" || client.Client != "" || s.Devices[src.ID].Binding != client.Binding {
			return "请选择未登记的来源设备，粘贴一行 Ed25519 SSH 公钥。"
		}
		line := strings.TrimSpace(string(ssh.MarshalAuthorizedKey(pub)))
		for _, entry := range s.Devices {
			if entry.Client == line {
				return "该公钥已绑定其他设备。"
			}
		}
		client.Client, client.Binding = line, src.Binding
		s.Devices[src.ID] = client
	case "unbind":
		entry, ok := s.Devices[a.Source]
		if !ok || entry.Client == "" {
			return "来源公钥不存在。"
		}
		entry.Client = ""
		s.Devices[a.Source] = entry
		s.Grants = slices.DeleteFunc(s.Grants, func(g caGrant) bool { return g.Source == a.Source })
	case "grant":
		if (client.Client == "" && !strings.HasPrefix(a.Source, "web:")) || len(issuer.Seed) == 0 || !caUsername.MatchString(a.User) ||
			slices.Contains(s.Grants, a.caGrant) {
			return "请检查来源公钥、目标 CA、系统账号和重复授权。"
		}
		s.Grants = append(s.Grants, a.caGrant)
	case "revoke":
		s.Grants = slices.DeleteFunc(s.Grants, func(g caGrant) bool { return g == a.caGrant })
	default:
		return "未知操作。"
	}
	return ""
}

func (ca *consoleCA) admin(w http.ResponseWriter, r *http.Request) {
	var a caAction
	if r.Method == http.MethodPost && json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192)).Decode(&a) != nil {
		caError(w, 400, "无效的授权请求。")
		return
	}
	ca.mu.Lock()
	defer ca.mu.Unlock()
	s, err := ca.load()
	if err != nil {
		caError(w, 503, "无法读取 SSH CA 配置。")
		return
	}
	nodes := ca.nodes()
	ca.pruneInvites(nodes)
	if r.Method == http.MethodPost {
		if a.Action == "grant" && strings.HasPrefix(a.Source, "web:") && !ca.webOwner(a.Source) {
			caError(w, 400, "浏览器入网用户无效。")
			return
		}
		if a.Action == "invite" || a.Action == "approve" || a.Action == "reject" {
			if ca.registration(w, &a, nodes, s) {
				return
			}
		}
		if msg := s.update(a, nodes); msg != "" {
			caError(w, 400, msg)
			return
		}
		if ca.save(s) != nil {
			caError(w, 503, "无法保存 SSH CA 配置。")
			return
		}
		if a.Action == "bind" || a.Action == "unbind" {
			delete(ca.invites, a.Source)
		}
		log.Info().Str("action", a.Action).Str("source", a.Source).Str("target", a.Target).Str("account", a.User).Msg("SSH CA policy changed")
	}
	for id, entry := range s.Devices {
		node, ok := nodes[id]
		if !ok {
			node = caDevice{ID: id, Name: "已移除或过期的设备 #" + id, IPs: []string{}}
		}
		node.Stale = entry.Binding != node.Binding
		nodes[id] = node
	}
	for id, node := range nodes {
		entry := s.known(node)
		node.Pending = ca.invites[id].Pending
		if entry.Client != "" {
			if pub, err := clientKey(entry.Client); err == nil {
				node.Client = ssh.FingerprintSHA256(pub)
			}
		}
		if len(entry.Seed) > 0 {
			pub, err := ssh.NewPublicKey(ed25519.NewKeyFromSeed(entry.Seed).Public())
			if err != nil {
				caError(w, 503, "无法读取 CA 公钥。")
				return
			}
			node.Issuer = strings.TrimSpace(string(ssh.MarshalAuthorizedKey(pub)))
		}
		nodes[id] = node
	}
	caReply(w, 200, map[string]any{"devices": nodes, "grants": s.Grants})
}

type caRequest struct {
	Public string `json:"public"`
	IP     string `json:"ip"`
	User   string `json:"user"`
	Time   int64  `json:"time"`
	Nonce  string `json:"nonce"`
	Proof  []byte `json:"proof"`
}

func (req caRequest) verify(now int64) (ssh.PublicKey, bool) {
	ip, err := netip.ParseAddr(req.IP)
	if err != nil || ip.String() != req.IP || ip.Zone() != "" || !caUsername.MatchString(req.User) {
		return nil, false
	}
	return req.verifyProof(now, "ictp-ssh-v1\n"+req.IP+"\n"+req.User)
}

func (req caRequest) verifyProof(now int64, prefix string) (ssh.PublicKey, bool) {
	if req.Time < now-60 || req.Time > now+60 || len(req.Nonce) != 32 {
		return nil, false
	}
	pub, err := clientKey(req.Public)
	if err != nil || req.Public != strings.TrimSpace(string(ssh.MarshalAuthorizedKey(pub))) {
		return nil, false
	}
	body := fmt.Sprintf("%s\n%d\n%s", prefix, req.Time, req.Nonce)
	err = pub.Verify([]byte(body), &ssh.Signature{Format: ssh.KeyAlgoED25519, Blob: req.Proof})
	return pub, err == nil
}

func issueCertificate(pub ssh.PublicKey, seed []byte, src caDevice, grant caGrant, now int64) (string, error) {
	var sources []string
	for _, address := range src.IPs {
		ip, err := netip.ParseAddr(address)
		if err != nil {
			return "", err
		}
		sources = append(sources, netip.PrefixFrom(ip, ip.BitLen()).String())
	}
	if len(sources) == 0 || len(seed) != ed25519.SeedSize {
		return "", errors.New("invalid device")
	}
	signer, err := ssh.NewSignerFromKey(ed25519.NewKeyFromSeed(seed))
	if err != nil {
		return "", err
	}
	var serial [8]byte
	if _, err := rand.Read(serial[:]); err != nil {
		return "", err
	}
	cert := &ssh.Certificate{
		Key: pub, CertType: ssh.UserCert, Serial: binary.BigEndian.Uint64(serial[:]),
		KeyId:           "ictp/" + src.ID + "/" + grant.Target + "/" + grant.User,
		ValidPrincipals: []string{grant.User}, ValidAfter: uint64(now - 15), ValidBefore: uint64(now + 300),
		Permissions: ssh.Permissions{
			CriticalOptions: map[string]string{"source-address": strings.Join(sources, ",")},
			Extensions:      map[string]string{"permit-pty": ""},
		},
	}
	if err := cert.SignCert(rand.Reader, signer); err != nil {
		return "", err
	}
	log.Info().Str("key_id", cert.KeyId).Uint64("serial", cert.Serial).Msg("SSH certificate issued")
	return string(ssh.MarshalAuthorizedKey(cert)), nil
}

func (ca *consoleCA) sign(w http.ResponseWriter, r *http.Request) {
	var req caRequest
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&req) != nil {
		caError(w, 400, "invalid request")
		return
	}
	now := time.Now().Unix()
	pub, ok := req.verify(now)
	if !ok {
		caError(w, 401, "invalid signature or clock skew")
		return
	}
	ca.mu.Lock()
	defer ca.mu.Unlock()
	s, err := ca.load()
	if err != nil {
		caError(w, 503, "issuer unavailable")
		return
	}
	if ca.duplicate(req, now) {
		caError(w, 429, "duplicate request or busy")
		return
	}
	nodes := ca.nodes()
	for _, grant := range s.Grants {
		src, dst := nodes[grant.Source], nodes[grant.Target]
		if !src.Online || !dst.Online || grant.User != req.User || !slices.Contains(dst.IPs, req.IP) ||
			s.known(src).Client != req.Public || len(s.known(dst).Seed) == 0 {
			continue
		}
		cert, err := issueCertificate(pub, s.known(dst).Seed, src, grant, now)
		if err != nil {
			caError(w, 503, "issuer unavailable")
			return
		}
		ca.seen[req.Nonce] = req.Time + 60
		caReply(w, 200, map[string]string{"certificate": cert})
		return
	}
	caError(w, 403, "device offline or SSH access not granted")
}

// The admin page holds the API credential and the ID of the single-use
// enrollment key. Resolve the actual online source from Headscale state.
func (ca *consoleCA) webSign(w http.ResponseWriter, r *http.Request) {
	var req struct {
		caGrant
		KeyID  string `json:"keyId"`
		Public string `json:"public"`
		IP     string `json:"ip"`
	}
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&req) != nil || req.KeyID == "" || !caUsername.MatchString(req.User) {
		caError(w, 400, "无效的 Web SSH 请求。")
		return
	}
	pub, err := clientKey(req.Public)
	if err != nil {
		caError(w, 400, "临时 SSH 公钥无效。")
		return
	}
	ca.mu.Lock()
	defer ca.mu.Unlock()
	s, err := ca.load()
	if err != nil {
		caError(w, 503, "无法读取 SSH 授权。")
		return
	}
	src, owner := ca.webNode(req.KeyID)
	dst := ca.nodes()[req.Target]
	issuer := s.known(dst)
	if !src.Online || owner != req.Source || !strings.HasPrefix(owner, "web:") || !dst.Online ||
		!slices.Contains(dst.IPs, req.IP) || len(issuer.Seed) == 0 || !slices.Contains(s.Grants, req.caGrant) {
		caError(w, 403, "Web SSH 未获授权、临时身份过期或设备已离线。请刷新管理页。")
		return
	}
	cert, err := issueCertificate(pub, issuer.Seed, src, req.caGrant, time.Now().Unix())
	if err != nil {
		caError(w, 503, "Web SSH 证书签发失败。")
		return
	}
	log.Info().Str("owner", owner).Str("source", src.ID).Str("target", dst.ID).Str("account", req.User).Msg("Web SSH certificate issued")
	caReply(w, 200, map[string]string{"certificate": cert})
}
