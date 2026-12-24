package main

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httputil"
	"net/url"
	"sort"
	"strconv"
	"time"
)

//go:embed dashboard.js
var dashboardJS []byte

type summaryMember struct {
	ID, Name, IP   string
	Owner, Inviter bool
	LastSync       int64
}
type summaryNetwork struct {
	ID, Label, Subnet string
	Members           []summaryMember
}

func (r *Registry) summaries() []summaryNetwork {
	r.Lock()
	defer r.Unlock()
	rows := []summaryNetwork{}
	for _, n := range r.db.Networks {
		s := summaryNetwork{ID: n.ID, Label: n.Label, Subnet: "10.203." + strconv.Itoa(n.Subnet) + ".0/24"}
		for id, m := range n.Members {
			s.Members = append(s.Members, summaryMember{id, m.Name, m.IP, n.Owner == id, m.Invite, r.lastSync[m.Membership]})
		}
		sort.Slice(s.Members, func(i, j int) bool { return s.Members[i].IP < s.Members[j].IP })
		rows = append(rows, s)
	}
	sort.Slice(rows, func(i, j int) bool { return rows[i].Subnet < rows[j].Subnet })
	return rows
}

func dashboard(mux *http.ServeMux, r *Registry, proxy *httputil.ReverseProxy, upstream *url.URL) {
	client := &http.Client{Timeout: 4 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	mux.HandleFunc("GET /ictp/console/networks", func(w http.ResponseWriter, q *http.Request) {
		w.Header().Set("Cache-Control", "private, no-store")
		w.Header().Set("Content-Type", "application/json")
		req, _ := http.NewRequestWithContext(q.Context(), "GET", upstream.String()+"/api/v1/console-info", nil)
		req.Header.Set("Cookie", q.Header.Get("Cookie"))
		res, err := client.Do(req)
		if err != nil {
			w.WriteHeader(502)
			return
		}
		defer res.Body.Close()
		var user struct{ Username string }
		if res.StatusCode != 200 || json.NewDecoder(io.LimitReader(res.Body, 4096)).Decode(&user) != nil || user.Username != "admin" {
			w.WriteHeader(403)
			return
		}
		json.NewEncoder(w).Encode(map[string]any{"networks": r.summaries(), "now": time.Now().Unix()})
	})
	mux.HandleFunc("GET /ictp/console/dashboard.js", func(w http.ResponseWriter, q *http.Request) {
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		w.Write(dashboardJS)
	})
	// Add a read-only card without modifying the upstream SPA or its device APIs.
	proxy.ModifyResponse = func(res *http.Response) error {
		if res.Request.Method != "GET" || res.Request.URL.Path != "/" || res.StatusCode != 200 || res.Header.Get("Content-Encoding") != "" {
			return nil
		}
		body, err := io.ReadAll(res.Body)
		res.Body.Close()
		if err != nil {
			return err
		}
		body = bytes.Replace(body, []byte("</body>"), []byte(`<script defer src="/ictp/console/dashboard.js?v=2"></script></body>`), 1)
		res.ContentLength = int64(len(body))
		res.Body = io.NopCloser(bytes.NewReader(body))
		res.Header.Set("Content-Length", strconv.Itoa(len(body)))
		res.Header.Del("ETag")
		res.Header.Set("Cache-Control", "no-store")
		return nil
	}
	mux.HandleFunc("/", func(w http.ResponseWriter, q *http.Request) {
		if q.URL.Path == "/" {
			q.Header.Set("Accept-Encoding", "identity")
			q.Header.Del("If-None-Match")
			q.Header.Del("If-Modified-Since")
		}
		proxy.ServeHTTP(w, q)
	})
}
