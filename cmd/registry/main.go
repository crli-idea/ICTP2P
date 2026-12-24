// Registry stores membership and per-device encrypted network keys. Traffic never enters here.
package main

import (
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"
)

var b64 = base64.RawURLEncoding
var idFormat = regexp.MustCompile(`^[\w-]{43}$`)

type Device struct {
	Membership     string
	Name, Cert, IP string
	Port           int
	Invite         bool
}
type Request struct {
	Op, Network, Label, Token, Target, Nonce, Box string
	Time                                          int64
	Revision                                      int
	Allow                                         bool
	Device                                        Device
	Boxes                                         map[string]string
}
type Network struct {
	ID, Label, Owner        string
	Subnet, Revision, Epoch int
	Members                 map[string]Device
	Boxes                   map[string]string
}
type Invitation struct {
	Network, Issuer, Applicant string
	Device                     Device
	Expires                    int64
}
type DB struct {
	Networks map[string]*Network
	Tickets  map[string]*Invitation
	Used     map[string]int64
}
type Registry struct {
	sync.Mutex
	db       DB
	path     string
	seen     map[string]int64
	lastSync map[string]int64
	rates    map[string]int
	minute   int64
}

func digest(raw []byte) string { sum := sha256.Sum256(raw); return b64.EncodeToString(sum[:]) }
func random() string           { b := make([]byte, 32); rand.Read(b); return b64.EncodeToString(b) }
func authenticate(raw []byte, signature string, now int64) (Request, string, error) {
	var q Request
	bad := errors.New("设备签名无效或系统时间偏差超过 90 秒")
	if json.Unmarshal(raw, &q) != nil || !idFormat.MatchString(q.Nonce) || q.Time < now-90 || q.Time > now+90 || len(q.Device.Cert) > 2048 {
		return q, "", bad
	}
	der, e := b64.DecodeString(q.Device.Cert)
	if e != nil {
		return q, "", bad
	}
	cert, e := x509.ParseCertificate(der)
	if e != nil {
		return q, "", bad
	}
	key, ok := cert.PublicKey.(*ecdsa.PublicKey)
	if !ok || key.Curve.Params().Name != "P-256" {
		return q, "", bad
	}
	sig, e := b64.DecodeString(signature)
	hash := sha256.Sum256(append([]byte("ictp-registry-v1\n"), raw...))
	if e != nil || !ecdsa.VerifyASN1(key, hash[:], sig) {
		return q, "", bad
	}
	return q, digest(der), nil
}
func validBox(s string) bool { return len(s) > 180 && len(s) < 1024 && strings.Count(s, ".") == 4 }
func (db *DB) count(id string) int {
	n := 0
	for _, net := range db.Networks {
		if _, ok := net.Members[id]; ok {
			n++
		}
	}
	return n
}
func (db *DB) view(id string, now int64) any {
	nets := []any{}
	incoming := []any{}
	applying := []any{}
	for _, n := range db.Networks {
		me, ok := n.Members[id]
		if !ok {
			continue
		}
		nets = append(nets, map[string]any{"id": n.ID, "label": n.Label, "owner": n.Owner == id, "invite": me.Invite, "me": me, "members": n.Members, "box": n.Boxes[id], "epoch": n.Epoch, "revision": n.Revision})
	}
	for key, t := range db.Tickets {
		if t.Expires <= now || t.Applicant == "" {
			continue
		}
		n := db.Networks[t.Network]
		if n == nil {
			continue
		}
		info := map[string]any{"request": key, "network": n.ID, "label": n.Label, "expires": t.Expires, "target": t.Applicant, "name": t.Device.Name, "cert": t.Device.Cert}
		if t.Issuer == id {
			incoming = append(incoming, info)
		}
		if t.Applicant == id {
			applying = append(applying, info)
		}
	}
	return map[string]any{"networks": nets, "incoming": incoming, "applying": applying}
}
func (db *DB) update(q Request, id string, now int64) (any, error) {
	fail := func(s string) (any, error) { return nil, errors.New(s) }
	for k, t := range db.Tickets {
		if t.Expires <= now {
			delete(db.Tickets, k)
		}
	}
	for k, t := range db.Used {
		if t <= now {
			delete(db.Used, k)
		}
	}
	if _, ok := db.Used[q.Nonce]; ok {
		return fail("重复请求")
	}
	db.Used[q.Nonce] = q.Time + 91
	d := q.Device
	d.IP = ""
	d.Invite = false
	d.Membership = random()
	if q.Op == "create" || q.Op == "join" {
		if len(d.Name) == 0 || len(d.Name) > 128 || d.Port < 1024 || d.Port > 65535 || db.count(id) >= 12 {
			return fail("设备信息无效或已达 12 个网络上限")
		}
	}
	n := db.Networks[q.Network]
	if q.Op == "create" {
		if n != nil || !idFormat.MatchString(q.Network) || strings.TrimSpace(q.Label) == "" || len([]rune(q.Label)) > 40 || !validBox(q.Box) {
			return fail("请检查网络名称和设备信息")
		}
		used := [256]bool{}
		for _, v := range db.Networks {
			used[v.Subnet] = true
		}
		subnet := 1
		for subnet < 255 && used[subnet] {
			subnet++
		}
		if subnet == 255 {
			return fail("暂无可用网段")
		}
		d.IP = fmt.Sprintf("10.203.%d.1", subnet)
		d.Invite = true
		db.Networks[q.Network] = &Network{q.Network, q.Label, id, subnet, 1, 1, map[string]Device{id: d}, map[string]string{id: q.Box}}
		return map[string]string{"network": q.Network}, nil
	}
	if q.Op == "join" {
		t := db.Tickets[digest([]byte(q.Token))]
		if t == nil || t.Applicant != "" || t.Network != q.Network || n == nil {
			return fail("邀请无效、已使用或已过期")
		}
		if _, ok := n.Members[id]; ok {
			return fail("本机已在该网络中")
		}
		for _, v := range db.Tickets {
			if v.Network == q.Network && v.Applicant == id {
				return fail("已申请，请等待邀请方确认")
			}
		}
		t.Applicant = id
		t.Device = d
		return map[string]string{"network": n.ID}, nil
	}
	if n == nil {
		return fail("网络不存在")
	}
	me, ok := n.Members[id]
	if !ok {
		return fail("没有网络权限")
	}
	switch q.Op {
	case "invite":
		if !me.Invite {
			return fail("没有邀请权限")
		}
		count := 0
		for _, t := range db.Tickets {
			if t.Issuer == id {
				count++
			}
		}
		if count >= 12 {
			return fail("有效邀请过多，请稍后重试")
		}
		token := random()
		db.Tickets[digest([]byte(token))] = &Invitation{Network: n.ID, Issuer: id, Expires: now + 300}
		return map[string]any{"token": token, "expires": now + 300}, nil
	case "approve", "reject":
		t := db.Tickets[q.Token]
		if !me.Invite || t == nil || t.Network != n.ID || t.Issuer != id || t.Applicant == "" || t.Applicant != q.Target {
			return fail("入网请求已失效")
		}
		if q.Op == "approve" {
			if !validBox(q.Box) || q.Revision != n.Revision || db.count(t.Applicant) >= 12 || len(n.Members) >= 64 {
				return fail("成员状态变化或数量已达上限，请刷新")
			}
			if _, ok := n.Members[q.Target]; ok {
				return fail("设备已在此网络")
			}
			used := map[string]bool{}
			for _, m := range n.Members {
				used[m.IP] = true
			}
			for i := 2; i <= 253; i++ {
				ip := fmt.Sprintf("10.203.%d.%d", n.Subnet, i)
				if !used[ip] {
					t.Device.IP = ip
					break
				}
			}
			n.Members[q.Target] = t.Device
			n.Boxes[q.Target] = q.Box
			n.Revision++
		}
		delete(db.Tickets, q.Token)
	case "delegate", "remove", "dissolve":
		if n.Owner != id || n.Revision != q.Revision {
			return fail("仅网络所有者可管理，请刷新")
		}
		if q.Op == "dissolve" {
			delete(db.Networks, n.ID)
		} else {
			peer, ok := n.Members[q.Target]
			if !ok || q.Target == id {
				return fail("请选择其他设备")
			}
			if q.Op == "delegate" {
				peer.Invite = q.Allow
				n.Members[q.Target] = peer
			} else {
				if len(q.Boxes) != len(n.Members)-1 {
					return fail("新密钥数量不匹配")
				}
				for k := range n.Members {
					if k != q.Target && !validBox(q.Boxes[k]) {
						return fail("缺少成员的新密钥")
					}
				}
				delete(n.Members, q.Target)
				n.Boxes = q.Boxes
				n.Epoch++
			}
			n.Revision++
		}
		for k, t := range db.Tickets {
			if t.Network == n.ID && (q.Op == "dissolve" || (t.Issuer == q.Target && !n.Members[q.Target].Invite)) {
				delete(db.Tickets, k)
			}
		}
	default:
		return fail("未知操作")
	}
	return map[string]bool{"ok": true}, nil
}
func (r *Registry) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	fail := func(status int, msg string) {
		w.WriteHeader(status)
		json.NewEncoder(w).Encode(map[string]string{"error": msg})
	}
	if req.Method != "POST" || req.Header.Get("Origin") != "" {
		fail(403, "无效请求")
		return
	}
	raw, e := io.ReadAll(http.MaxBytesReader(w, req.Body, 96<<10))
	if e != nil {
		fail(400, "请求过大")
		return
	}
	now := time.Now().Unix()
	ip := req.Header.Get("X-Forwarded-For")
	r.Lock()
	defer r.Unlock()
	if r.minute != now/60 {
		r.minute = now / 60
		r.rates = map[string]int{}
		for k, t := range r.seen {
			if t <= now {
				delete(r.seen, k)
			}
		}
	}
	r.rates[ip]++
	if r.rates[ip] > 480 || len(r.seen) > 30000 {
		fail(429, "请求过多")
		return
	}
	q, id, e := authenticate(raw, req.Header.Get("X-Device-Signature"), now)
	if e != nil {
		fail(403, e.Error())
		return
	}
	if _, ok := r.seen[q.Nonce]; ok {
		fail(409, "重复请求")
		return
	}
	r.seen[q.Nonce] = q.Time + 91
	if q.Op == "sync" {
		for _, n := range r.db.Networks {
			if m, ok := n.Members[id]; ok {
				r.lastSync[m.Membership] = now
			}
		}
		json.NewEncoder(w).Encode(r.db.view(id, now))
		return
	}
	if q.Op == "create" {
		r.rates["create/"+ip]++
		if r.rates["create/"+ip] > 6 {
			fail(429, "创建过于频繁")
			return
		}
	}
	// Commit the new snapshot before publishing it to readers.
	old, _ := json.Marshal(r.db)
	var next DB
	if json.Unmarshal(old, &next) != nil {
		fail(500, "存储异常")
		return
	}
	result, e := next.update(q, id, now)
	if e != nil {
		fail(400, e.Error())
		return
	}
	data, e := json.Marshal(next)
	if e != nil || os.WriteFile(r.path+".tmp", data, 0600) != nil || os.Rename(r.path+".tmp", r.path) != nil {
		fail(500, "无法保存网络")
		return
	}
	r.db = next
	if q.Op == "remove" || q.Op == "dissolve" {
		current := map[string]int64{}
		for _, n := range r.db.Networks {
			for _, m := range n.Members {
				current[m.Membership] = r.lastSync[m.Membership]
			}
		}
		r.lastSync = current
	}
	json.NewEncoder(w).Encode(result)
}

var asset = regexp.MustCompile(`^/ictp/releases/(latest.json|ICTP2P-[0-9]+\.[0-9]+\.[0-9]+-Windows-x64\.zip)$`)

func main() {
	r := &Registry{path: "registry.json", seen: map[string]int64{}, db: DB{map[string]*Network{}, map[string]*Invitation{}, map[string]int64{}}}
	if data, e := os.ReadFile(r.path); e == nil {
		if json.Unmarshal(data, &r.db) != nil || r.db.Networks == nil || r.db.Tickets == nil || r.db.Used == nil {
			log.Fatal("invalid registry database")
		}
	} else if !os.IsNotExist(e) {
		log.Fatal(e)
	}
	mux := http.NewServeMux()
	mux.Handle("/ictp/v1", r)
	mux.HandleFunc("GET /ictp/join", func(w http.ResponseWriter, q *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
		fmt.Fprint(w, `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width, initial-scale=1"><title>加入 ICTP2P</title><h2>加入 ICTP2P 网络</h2><p>复制浏览器地址栏里的完整链接，在本机 ICTP2P 中选择「加入网络」，粘贴后提交申请。也可直接使用客户端扫码。邀请在生成后 5 分钟内有效。</p>`)
	})
	mux.HandleFunc("GET /ictp/releases/", func(w http.ResponseWriter, q *http.Request) {
		if !asset.MatchString(q.URL.Path) {
			http.NotFound(w, q)
			return
		}
		w.Header().Set("Cache-Control", "no-cache")
		http.ServeFile(w, q, "releases/"+strings.TrimPrefix(q.URL.Path, "/ictp/releases/"))
	})
	// Reuse the existing local Nginx upstream. EasyTier Web stays on loopback.
	upstream, _ := url.Parse("http://127.0.0.1:11212")
	r.lastSync = map[string]int64{}
	proxy := httputil.NewSingleHostReverseProxy(upstream)
	dashboard(mux, r, proxy, upstream)
	addr := os.Getenv("ICTP_REGISTRY_LISTEN")
	if addr == "" {
		addr = "127.0.0.1:11211"
	}
	srv := http.Server{Addr: addr, Handler: mux, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 16384}
	log.Fatal(srv.ListenAndServe())
}
