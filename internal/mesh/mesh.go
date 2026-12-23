// Package mesh defines the IPv4 WireGuard lab's enrollment protocol.
package mesh

import (
	"encoding/base64"
	"errors"
	"net/netip"
	"regexp"
	"strings"
)

const ControlIP = "10.203.0.254"

type Member struct {
	IP    string `json:"ip"`
	Token string `json:"token"`
	Group string `json:"group"`
}

type Peer struct {
	ID        string `json:"id"`
	IP        string `json:"ip"`
	PublicKey string `json:"publicKey"`
	Endpoint  string `json:"endpoint"`
}

type Join struct {
	ID        string `json:"id"`
	PublicKey string `json:"publicKey"`
}

type Snapshot struct {
	ID     string `json:"id"`
	IP     string `json:"ip"`
	Tunnel *Peer  `json:"tunnel,omitempty"`
	Peers  []Peer `json:"peers"`
}

var identifier = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,80}$`)
var subnet = netip.MustParsePrefix("10.203.0.0/24")

func ValidID(s string) bool { return identifier.MatchString(s) }
func ValidIP(s string) bool {
	ip, err := netip.ParseAddr(s)
	return err == nil && subnet.Contains(ip) && ip.As4()[3] > 0 && ip.As4()[3] < 254
}
func ValidKey(key string) bool {
	b, err := base64.StdEncoding.Strict().DecodeString(key)
	return err == nil && len(b) == 32 && len(key) == 44 && key != "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
}
func ValidEndpoint(s string) bool {
	addr, err := netip.ParseAddrPort(s)
	return err == nil && addr.Addr().Is4() && addr.Addr().IsGlobalUnicast() && !subnet.Contains(addr.Addr()) && addr.Port() != 0
}

func CheckMembers(m map[string]Member) error {
	ips, tokens := map[string]bool{}, map[string]bool{}
	if len(m) == 0 {
		return errors.New("empty membership")
	}
	for id, v := range m {
		if !ValidID(id) || !ValidIP(v.IP) || ips[v.IP] || len(v.Token) < 16 || strings.TrimSpace(v.Token) != v.Token || tokens[v.Token] || !ValidID(v.Group) {
			return errors.New("each member needs a valid ID, group, unique token and unique virtual IP")
		}
		ips[v.IP], tokens[v.Token] = true, true
	}
	return nil
}

func (s Snapshot) Check(id, ownKey string, managed bool) error {
	if !ValidID(id) || s.ID != id || !ValidIP(s.IP) || managed != (s.Tunnel != nil) {
		return errors.New("invalid membership or discovery mode")
	}
	ips, keys, ids := map[string]bool{s.IP: true}, map[string]bool{ownKey: true}, map[string]bool{id: true}
	if p := s.Tunnel; p != nil {
		if p.IP != ControlIP || !ValidKey(p.PublicKey) || keys[p.PublicKey] || !ValidEndpoint(p.Endpoint) {
			return errors.New("invalid discovery tunnel")
		}
		keys[p.PublicKey] = true
	}
	for _, p := range s.Peers {
		if !ValidID(p.ID) || !ValidIP(p.IP) || !ValidKey(p.PublicKey) || !ValidEndpoint(p.Endpoint) || ids[p.ID] || ips[p.IP] || keys[p.PublicKey] {
			return errors.New("invalid or conflicting peer")
		}
		ips[p.IP], keys[p.PublicKey], ids[p.ID] = true, true, true
	}
	return nil
}
