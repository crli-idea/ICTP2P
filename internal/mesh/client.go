package mesh

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type Client struct {
	Origin, Token string
	Device        Join
	Lab           bool
}

var client = &http.Client{Timeout: 5 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

func (c Client) Join(ctx context.Context) (Snapshot, error) {
	var s Snapshot
	origin, token, id := c.Origin, c.Token, c.Device
	u, err := url.Parse(origin)
	if err != nil || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || (u.Scheme != "https" && (!c.Lab || u.Scheme != "http")) || !ValidID(id.ID) || len(token) < 16 {
		return s, errors.New("provide HTTPS control URL, device ID and credential, or use -peers")
	}
	b, _ := json.Marshal(id)
	req, err := http.NewRequestWithContext(ctx, "POST", strings.TrimSuffix(origin, "/")+"/api/join", bytes.NewReader(b))
	if err != nil {
		return s, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return s, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return s, fmt.Errorf("registration refused: HTTP %d", resp.StatusCode)
	}
	if err = json.NewDecoder(io.LimitReader(resp.Body, 128<<10)).Decode(&s); err != nil {
		return s, err
	}
	return s, s.Check(id.ID, id.PublicKey, true)
}

func (c Client) Sync(ctx context.Context, s Snapshot, apply func(Snapshot) error) error {
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
			next, err := c.Join(ctx)
			if err != nil {
				var netErr *url.Error
				if !errors.As(err, &netErr) {
					return err
				}
				log.Print("Control unreachable, retaining established peers")
				continue
			}
			if next.IP != s.IP || next.Tunnel.PublicKey != s.Tunnel.PublicKey {
				return errors.New("identity changed, restart required")
			}
			if err := apply(next); err != nil {
				return err
			}
		}
	}
}
