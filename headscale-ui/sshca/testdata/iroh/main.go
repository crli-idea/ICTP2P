// Isolated fixture for scripts/iroh-ssh-lab.js. No network listener or real
// control state. Only public SSH materials leave the client container.
package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"time"

	"github.com/crli-idea/ICTP2P/headscale-ui/sshca"
	"golang.org/x/crypto/ssh"
)

func check(err error) {
	if err != nil {
		panic(err)
	}
}

func post(handler http.HandlerFunc, body any, want int) []byte {
	b, err := json.Marshal(body)
	check(err)
	w := httptest.NewRecorder()
	handler(w, httptest.NewRequest("POST", "/", bytes.NewReader(b)))
	if w.Code != want {
		panic(fmt.Sprintf("CA response %d, expected %d", w.Code, want))
	}
	return w.Body.Bytes()
}

func main() {
	dir, err := os.MkdirTemp("/lab", "issuer-")
	check(err)
	defer os.RemoveAll(dir)
	const target = "192.0.2.2"
	source := "192.0.2.1"
	ca := sshca.New(dir, sshca.Directory{Nodes: func() map[string]sshca.Device {
		return map[string]sshca.Device{
			"a": {ID: "a", Binding: "fixture-a", IPs: []string{source}, Online: true},
			"b": {ID: "b", Binding: "fixture-b", IPs: []string{target}, Online: true},
		}
	}})
	data, err := os.ReadFile("/lab/client")
	check(err)
	key, err := ssh.ParseRawPrivateKey(data)
	check(err)
	signer, err := ssh.NewSignerFromKey(key)
	check(err)
	pub := strings.TrimSpace(string(ssh.MarshalAuthorizedKey(signer.PublicKey())))
	grant := map[string]string{"source": "a", "target": "b", "user": "tester"}
	post(ca.Admin, map[string]string{"action": "bind", "source": "a", "public": pub}, 200)
	var result struct{ Devices map[string]sshca.Device }
	check(json.Unmarshal(post(ca.Admin, map[string]string{"action": "trust", "target": "b"}, 200), &result))
	check(os.WriteFile("/lab/issuer.pub", []byte(result.Devices["b"].Issuer+"\n"), 0600))
	request := func() map[string]any {
		now, nonce := time.Now().Unix(), rand.Text()[:16]+rand.Text()[:16]
		msg := fmt.Sprintf("ictp-ssh-v1\n%s\ntester\n%d\n%s", target, now, nonce)
		return map[string]any{"ip": target, "user": "tester", "public": pub, "time": now,
			"nonce": nonce, "proof": ed25519.Sign(*key.(*ed25519.PrivateKey), []byte(msg))}
	}
	post(ca.Sign, request(), 403)
	grant["action"] = "grant"
	post(ca.Admin, grant, 200)
	for _, variant := range []string{"original", "forwarded"} {
		if variant == "forwarded" {
			// The target's TCP forwarder is sshd's immediate peer. Loopback
			// is not proof of the remote Iroh identity, so this is lab-only.
			source = "127.0.0.1"
		}
		var signed struct{ Certificate string }
		check(json.Unmarshal(post(ca.Sign, request(), 200), &signed))
		check(os.WriteFile("/lab/"+variant+".pub", []byte(signed.Certificate+"\n"), 0600))
	}
	grant["action"] = "revoke"
	post(ca.Admin, grant, 200)
	post(ca.Sign, request(), 403)
	fmt.Println("CA: before grant 403, issued two 5-minute certificates, after revoke 403")
}
