package hscontrol

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"golang.org/x/crypto/ssh"
)

func TestConsoleCA(t *testing.T) {
	devices := map[string]caDevice{
		"1": {ID: "1", Binding: "laptop", IPs: []string{"100.64.0.1"}, Online: true},
		"2": {ID: "2", Binding: "server", IPs: []string{"100.64.0.2"}, Online: true},
		"3": {ID: "3", Binding: "other", IPs: []string{"100.64.0.3"}, Online: true},
	}
	ca := &consoleCA{dir: t.TempDir(), nodes: func() map[string]caDevice {
		out := make(map[string]caDevice)
		for k, v := range devices {
			out[k] = v
		}
		return out
	}, seen: make(map[string]int64)}
	_, key, err := ed25519.GenerateKey(rand.Reader)
	require.NoError(t, err)
	signer, err := ssh.NewSignerFromKey(key)
	require.NoError(t, err)
	line := strings.TrimSpace(string(ssh.MarshalAuthorizedKey(signer.PublicKey())))
	post := func(handler func(http.ResponseWriter, *http.Request), body any, status int) []byte {
		t.Helper()
		b, err := json.Marshal(body)
		require.NoError(t, err)
		w := httptest.NewRecorder()
		handler(w, httptest.NewRequest("POST", "/", bytes.NewReader(b)))
		require.Equal(t, status, w.Code, w.Body.String())
		return w.Body.Bytes()
	}
	grant := caGrant{Source: "1", Target: "2", User: "tester"}
	post(ca.admin, caAction{Action: "bind", caGrant: grant, Public: "invalid\n" + line}, 400)
	post(ca.admin, caAction{Action: "bind", caGrant: grant, Public: line}, 200)
	post(ca.admin, caAction{Action: "trust", caGrant: grant}, 200)
	post(ca.admin, caAction{Action: "trust", caGrant: caGrant{Target: "3"}}, 200)
	request := func(ip, user string) caRequest {
		r := caRequest{Public: line, IP: ip, User: user, Nonce: rand.Text()[:16] + rand.Text()[:16], Time: time.Now().Unix()}
		msg := fmt.Sprintf("ictp-ssh-v1\n%s\n%s\n%d\n%s", r.IP, r.User, r.Time, r.Nonce)
		r.Proof = ed25519.Sign(key, []byte(msg))
		return r
	}
	post(ca.sign, request("100.64.0.2", "tester"), 403)
	data := post(ca.admin, caAction{Action: "grant", caGrant: grant}, 200)
	require.NotContains(t, string(data), "seed")
	info, err := os.Stat(filepath.Join(ca.dir, "authority.json"))
	require.NoError(t, err)
	require.Equal(t, os.FileMode(0600), info.Mode().Perm())
	r := request("100.64.0.2", "tester")
	var result struct{ Certificate string }
	require.NoError(t, json.Unmarshal(post(ca.sign, r, 200), &result))
	post(ca.sign, r, 429)
	parsed, _, _, _, err := ssh.ParseAuthorizedKey([]byte(result.Certificate))
	require.NoError(t, err)
	cert := parsed.(*ssh.Certificate)
	check := &ssh.CertChecker{SupportedCriticalOptions: []string{"source-address"}}
	require.NoError(t, check.CheckCert("tester", cert))
	require.Error(t, check.CheckCert("root", cert))
	require.Equal(t, "100.64.0.1/32", cert.CriticalOptions["source-address"])
	check.Clock = func() time.Time { return time.Now().Add(301 * time.Second) }
	require.Error(t, check.CheckCert("tester", cert))
	post(ca.sign, request("100.64.0.2", "root"), 403)
	post(ca.sign, request("100.64.0.3", "tester"), 403)
	r.User = "root"
	post(ca.sign, r, 401)
	original := devices["1"]
	devices["1"] = caDevice{ID: "1", Binding: "replacement", Online: true, IPs: original.IPs}
	post(ca.sign, request("100.64.0.2", "tester"), 403)
	devices["1"] = original
	post(ca.admin, caAction{Action: "revoke", caGrant: grant}, 200)
	post(ca.sign, request("100.64.0.2", "tester"), 403)
	post(ca.admin, caAction{Action: "grant", caGrant: grant}, 200)
	post(ca.admin, caAction{Action: "reset", caGrant: grant}, 400)
	devices["2"] = caDevice{ID: "2", Binding: "new-owner", Online: true, IPs: []string{"100.64.0.2"}}
	post(ca.sign, request("100.64.0.2", "tester"), 403)
	post(ca.admin, caAction{Action: "reset", caGrant: grant}, 200)
	post(ca.admin, caAction{Action: "trust", caGrant: grant}, 200)
	post(ca.sign, request("100.64.0.2", "tester"), 403)
}
