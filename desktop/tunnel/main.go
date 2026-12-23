// ICTP2P's application-only WireGuard endpoint. The parent owns its lifetime
// and passes configuration over stdin, never on a command line.
package main

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/crli-idea/ICTP2P/internal/mesh"
	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/tun/netstack"
)

type setup struct {
	Mode, ID, Origin, Token string
	Port, UDP               uint16
	Static                  *mesh.Snapshot
}

func identity(dir string) (*ecdh.PrivateKey, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	path := filepath.Join(dir, "tunnel.key")
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		k, err := ecdh.X25519().GenerateKey(rand.Reader)
		if err != nil {
			return nil, err
		}
		f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return nil, err
		}
		_, err = f.Write(k.Bytes())
		return k, errors.Join(err, f.Close())
	}
	if err != nil {
		return nil, err
	}
	return ecdh.X25519().NewPrivateKey(data)
}

type tunnel struct {
	wg      *device.Device
	current map[string]mesh.Peer
}

func hexKey(public string) string {
	b, _ := base64.StdEncoding.DecodeString(public) // already validated by Snapshot.Check
	return hex.EncodeToString(b)
}

func (t *tunnel) apply(s mesh.Snapshot) error {
	next := map[string]mesh.Peer{}
	if s.Tunnel != nil {
		next[mesh.ControlIP] = *s.Tunnel
	}
	for _, p := range s.Peers {
		next[p.IP] = p
	}
	var cfg strings.Builder
	for ip, p := range t.current {
		if next[ip].PublicKey != p.PublicKey {
			fmt.Fprintf(&cfg, "public_key=%s\nremove=true\n", hexKey(p.PublicKey))
		}
	}
	for ip, p := range next {
		if t.current[ip] == p {
			continue
		}
		keep := 25
		if ip == mesh.ControlIP {
			keep = 10
		}
		fmt.Fprintf(&cfg, "public_key=%s\nreplace_allowed_ips=true\nallowed_ip=%s/32\nendpoint=%s\npersistent_keepalive_interval=%d\n", hexKey(p.PublicKey), ip, p.Endpoint, keep)
	}
	if cfg.Len() > 0 {
		if err := t.wg.IpcSet(cfg.String()); err != nil {
			return err
		}
	}
	t.current = next
	return nil
}

// Outbound traffic has no system-network fallback. Only peer API requests
// can traverse this local listener. Source downloads use the normal network.
func outbound(stack *netstack.Net, secret string) http.Handler {
	proxy := &httputil.ReverseProxy{
		Transport: &http.Transport{DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
			defer cancel()
			return stack.DialContext(ctx, network, addr)
		}, IdleConnTimeout: 30 * time.Second},
		Rewrite: func(r *httputil.ProxyRequest) {
			r.Out.URL.Scheme = "http"
			r.Out.URL.Host = r.In.Header.Get("X-Ictp-Peer")
			r.Out.Host = r.Out.URL.Host
			r.Out.Header.Del("X-Ictp-Peer")
			r.Out.Header.Del("X-Ictp-Bridge")
		},
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		dst, err := netip.ParseAddrPort(r.Header.Get("X-Ictp-Peer"))
		path := r.URL.Path
		if r.Header.Get("X-Ictp-Bridge") != secret || err != nil || !mesh.ValidIP(dst.Addr().String()) ||
			dst.Port() < 1024 || (!strings.HasPrefix(path, "/peer/") && path != "/api/register" && path != "/api/events") {
			http.Error(w, "invalid peer request", 403)
			return
		}
		proxy.ServeHTTP(w, r)
	})
}

func serve(l net.Listener, h http.Handler, errs chan<- error) {
	server := &http.Server{Handler: h, ReadHeaderTimeout: 8 * time.Second, IdleTimeout: 30 * time.Second}
	errs <- server.Serve(l)
}

func run() error {
	dir := flag.String("data", "", "private application directory")
	pub := flag.Bool("public", false, "print public key only")
	lab := flag.Bool("lab-http", false, "isolated Docker lab only")
	flag.Parse()
	k, err := identity(*dir)
	if err != nil {
		return err
	}
	public := base64.StdEncoding.EncodeToString(k.PublicKey().Bytes())
	if *pub {
		fmt.Println(public)
		return nil
	}
	in := json.NewDecoder(os.Stdin)
	var o setup
	if in.Decode(&o) != nil || o.Port < 1024 || o.UDP < 1024 {
		return errors.New("invalid tunnel settings")
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	c := mesh.Client{Device: mesh.Join{ID: o.ID, PublicKey: public}, Origin: o.Origin, Token: o.Token, Lab: *lab}
	var s mesh.Snapshot
	switch o.Mode {
	case "static":
		if o.Static == nil || len(o.Static.Peers) == 0 || o.Origin != "" || o.Token != "" {
			return errors.New("invalid static settings")
		}
		s = *o.Static
		err = s.Check(o.ID, public, false)
	case "managed":
		if o.Static != nil {
			return errors.New("unexpected static settings")
		}
		s, err = c.Join(ctx)
	default:
		return errors.New("unknown mode")
	}
	if err != nil {
		return err
	}
	ip := netip.MustParseAddr(s.IP)
	tun, stack, err := netstack.CreateNetTUN([]netip.Addr{ip}, nil, 1280)
	if err != nil {
		return err
	}
	wg := device.NewDevice(tun, conn.NewDefaultBind(), device.NewLogger(device.LogLevelSilent, ""))
	defer wg.Close()
	if err := wg.IpcSet(fmt.Sprintf("private_key=%x\nlisten_port=%d\n", k.Bytes(), o.UDP)); err != nil {
		return errors.New("cannot configure WireGuard")
	}
	if err := wg.Up(); err != nil {
		return errors.New("cannot open UDP port")
	}
	t := tunnel{wg: wg}
	if err := t.apply(s); err != nil {
		return err
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return err
	}
	defer listener.Close()
	secret := rand.Text()
	if err := json.NewEncoder(os.Stdout).Encode(map[string]string{"ip": s.IP, "bridge": listener.Addr().String(), "secret": secret}); err != nil {
		return err
	}
	// The parent supplies its local port only after successfully binding it.
	var port uint16
	if in.Decode(&port) != nil || port < 1024 {
		return errors.New("missing local service")
	}
	remote, err := stack.ListenTCPAddrPort(netip.AddrPortFrom(ip, o.Port))
	if err != nil {
		return err
	}
	defer remote.Close()
	local := fmt.Sprintf("127.0.0.1:%d", port)
	incoming := &httputil.ReverseProxy{Transport: &http.Transport{IdleConnTimeout: 30 * time.Second},
		Rewrite: func(r *httputil.ProxyRequest) {
			r.Out.URL.Scheme = "http"
			r.Out.URL.Host = local
			r.Out.Host = local
		}}
	errs := make(chan error, 3)
	go serve(remote, incoming, errs)
	go serve(listener, outbound(stack, secret), errs)
	go func() { _, _ = io.Copy(io.Discard, os.Stdin); cancel() }()
	if s.Tunnel != nil {
		go func() { errs <- c.Sync(ctx, s, t.apply) }()
	}
	select {
	case <-ctx.Done():
		return nil
	case err := <-errs:
		return err
	}
}

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}
