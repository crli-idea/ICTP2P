package mesh

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// Only use this backend in a dedicated Linux network namespace.
func run(input []byte, name string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Stdin = bytes.NewReader(input)
	out, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("%s %s: %w", name, args[0], err)
	}
	return strings.TrimSpace(string(out)), nil
}
func call(name string, args ...string) error { _, err := run(nil, name, args...); return err }

func Identity(dir string) (string, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return "", err
	}
	path := filepath.Join(dir, "wg-private.key")
	key, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		value, e := run(nil, "wg", "genkey")
		if e != nil {
			return "", e
		}
		key = []byte(value + "\n")
		f, e := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if e != nil {
			return "", e
		}
		_, e = f.Write(key)
		if e = errors.Join(e, f.Close()); e != nil {
			return "", e
		}
	} else if err != nil {
		return "", err
	}
	return run(key, "wg", "pubkey")
}

type Device struct{ peers map[string]Peer }

func Open(dir, ip string) (*Device, error) {
	if ip != ControlIP && !ValidIP(ip) {
		return nil, errors.New("invalid virtual address")
	}
	if err := call("ip", "link", "add", "dev", "wg0", "type", "wireguard"); err != nil {
		return nil, err
	}
	d := &Device{peers: map[string]Peer{}}
	for _, cmd := range [][]string{
		{"ip", "address", "add", ip + "/32", "dev", "wg0"},
		{"wg", "set", "wg0", "private-key", filepath.Join(dir, "wg-private.key"), "listen-port", "51820"},
		{"ip", "link", "set", "wg0", "up"},
	} {
		if err := call(cmd[0], cmd[1:]...); err != nil {
			d.Close()
			return nil, err
		}
	}
	return d, nil
}
func (d *Device) Close() { _ = call("ip", "link", "del", "wg0") }
func (d *Device) Observe(p Peer) error {
	if d.peers[p.IP] == p {
		return nil
	}
	if err := call("wg", "set", "wg0", "peer", p.PublicKey, "allowed-ips", p.IP+"/32"); err != nil {
		return err
	}
	d.peers[p.IP] = p
	return nil
}
func (d *Device) Endpoints() (map[string]string, error) {
	out, err := run(nil, "wg", "show", "wg0", "endpoints")
	if err != nil {
		return nil, err
	}
	result := map[string]string{}
	for _, line := range strings.Split(out, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 2 && ValidEndpoint(fields[1]) {
			result[fields[0]] = fields[1]
		}
	}
	return result, nil
}

func (d *Device) Apply(s Snapshot) error {
	next := map[string]Peer{}
	if s.Tunnel != nil {
		next[ControlIP] = *s.Tunnel
	}
	for _, p := range s.Peers {
		next[p.IP] = p
	}
	for ip, old := range d.peers {
		if next[ip].PublicKey == old.PublicKey {
			continue
		}
		if err := call("wg", "set", "wg0", "peer", old.PublicKey, "remove"); err != nil {
			return err
		}
		if err := call("ip", "route", "del", ip+"/32", "dev", "wg0"); err != nil {
			return err
		}
		delete(d.peers, ip)
	}
	for ip, p := range next {
		if d.peers[ip] == p {
			continue
		}
		keepalive := "25"
		if ip == ControlIP {
			keepalive = "10"
		}
		if err := call("wg", "set", "wg0", "peer", p.PublicKey, "allowed-ips", ip+"/32", "endpoint", p.Endpoint, "persistent-keepalive", keepalive); err != nil {
			return err
		}
		if err := call("ip", "route", "replace", ip+"/32", "dev", "wg0"); err != nil {
			return err
		}
		d.peers[ip] = p
	}
	return nil
}
