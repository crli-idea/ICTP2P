// ictp-ssh obtains a short-lived certificate, then runs the system OpenSSH.
package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"golang.org/x/crypto/ssh"
)

const usage = `ictp-ssh init https://<Headscale 域名>
ictp-ssh setup https://<Headscale 域名> 来源虚拟IP 一次性安装码
ictp-ssh sync
ictp-ssh public
ictp-ssh 用户名@虚拟IP
ictp-ssh cert 用户名@虚拟IP
ictp-ssh config 用户名@虚拟IP`

var account = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$`)

func initialize(dir, origin string) error {
	u, err := url.Parse(origin)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil ||
		u.RawQuery != "" || u.Fragment != "" || (u.Path != "" && u.Path != "/") {
		return errors.New("请指定 HTTPS 组网域名")
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	server := filepath.Join(dir, "server")
	origin = "https://" + u.Host
	if old, err := os.ReadFile(server); err == nil && string(old) != origin {
		return errors.New("已绑定其他服务器，请先检查 ~/.ssh/ictp/server")
	}
	name := filepath.Join(dir, "identity")
	if _, err := os.Stat(name); errors.Is(err, os.ErrNotExist) {
		_, priv, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			return err
		}
		block, err := ssh.MarshalPrivateKey(priv, "ictp-ssh")
		if err != nil {
			return err
		}
		f, err := os.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err != nil {
			return err
		}
		if err := errors.Join(pem.Encode(f, block), f.Close()); err != nil {
			return err
		}
	}
	return os.WriteFile(server, []byte(origin), 0600)
}

type response struct {
	Certificate string
	Targets     []string
	Registered  bool
}

func post(origin, endpoint, prefix string, fields map[string]any, signer ssh.Signer) (response, error) {
	var result response
	nonce := make([]byte, 16)
	if _, err := rand.Read(nonce); err != nil {
		return result, err
	}
	stamp := time.Now().Unix()
	message := fmt.Sprintf("%s\n%d\n%x", prefix, stamp, nonce)
	sig, err := signer.Sign(rand.Reader, []byte(message))
	if err != nil {
		return result, err
	}
	fields["time"], fields["nonce"], fields["proof"] = stamp, hex.EncodeToString(nonce), sig.Blob
	fields["public"] = strings.TrimSpace(string(ssh.MarshalAuthorizedKey(signer.PublicKey())))
	b, err := json.Marshal(fields)
	if err != nil {
		return result, err
	}
	client := http.Client{Timeout: 12 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	if endpoint == "targets" {
		client.Timeout = 3 * time.Second
	}
	resp, err := client.Post(origin+"/ictp/ssh/"+endpoint, "application/json", bytes.NewReader(b))
	if err != nil {
		return result, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		switch resp.StatusCode {
		case 403:
			if endpoint == "enroll" {
				return result, errors.New("请检查设备是否在线，或在管理页重新生成安装命令")
			}
			return result, errors.New("请检查两台设备是否在线、来源公钥是否登记，以及目标账号是否已授权")
		case 401:
			return result, errors.New("签名无效或设备时钟偏差超过 60 秒")
		case 409:
			return result, errors.New("此设备已登记其他公钥，请先核对管理页上的指纹")
		default:
			return result, fmt.Errorf("SSH 服务请求失败，HTTP %d", resp.StatusCode)
		}
	}
	err = json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&result)
	return result, err
}

func valid(text, user string, signer ssh.Signer) bool {
	key, _, opts, rest, err := ssh.ParseAuthorizedKey([]byte(text))
	cert, ok := key.(*ssh.Certificate)
	if err != nil || !ok || len(opts) > 0 || len(rest) > 0 || cert.CertType != ssh.UserCert ||
		len(cert.ValidPrincipals) != 1 || cert.ValidPrincipals[0] != user ||
		!bytes.Equal(cert.Key.Marshal(), signer.PublicKey().Marshal()) ||
		cert.ValidBefore < uint64(time.Now().Unix()+20) || cert.ValidBefore > uint64(time.Now().Unix()+360) ||
		cert.CriticalOptions["source-address"] == "" {
		return false
	}
	// OpenSSH enforces this option against the actual TCP peer at login.
	check := ssh.CertChecker{SupportedCriticalOptions: []string{"source-address"}}
	return check.CheckCert(user, cert) == nil
}

func run(args []string) error {
	if len(args) == 0 || args[0] == "--help" {
		fmt.Println(usage)
		return nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	dir := filepath.Join(home, ".ssh", "ictp")
	if args[0] == "setup" {
		if len(args) != 4 {
			return errors.New(usage)
		}
		return setup(dir, args[1], args[2], args[3])
	}
	if args[0] == "init" {
		if len(args) != 2 {
			return errors.New(usage)
		}
		if err := initialize(dir, args[1]); err != nil {
			return err
		}
		args = []string{"public"}
	}
	identity := filepath.Join(dir, "identity")
	raw, err := os.ReadFile(identity)
	if err != nil {
		return errors.New("请先执行 ictp-ssh init https://<Headscale 域名>")
	}
	signer, err := ssh.ParsePrivateKey(raw)
	if err != nil {
		return err
	}
	if len(args) == 1 && args[0] == "public" {
		fmt.Print(string(ssh.MarshalAuthorizedKey(signer.PublicKey())))
		fmt.Fprintln(os.Stderr, ssh.FingerprintSHA256(signer.PublicKey()))
		return nil
	}
	server, err := os.ReadFile(filepath.Join(dir, "server"))
	if err != nil {
		return err
	}
	origin := string(server)
	if !strings.HasPrefix(origin, "https://") {
		return errors.New("签发服务必须使用 HTTPS")
	}
	if len(args) == 1 && args[0] == "sync" {
		return syncTargets(dir, origin, signer)
	}
	mode := "ssh"
	if len(args) == 2 && (args[0] == "cert" || args[0] == "config") {
		mode, args = args[0], args[1:]
	}
	if len(args) != 1 {
		return errors.New(usage)
	}
	user, ip, err := parseTarget(args[0])
	if err != nil {
		return errors.New("请指定系统用户名和 Tailscale 虚拟 IP")
	}
	cache := cacheName(origin, user, ip)
	path := filepath.Join(dir, cache)
	if mode == "config" {
		exe, err := executable()
		if err != nil {
			return err
		}
		fmt.Print(stanza(exe, user, ip, cache))
		return nil
	}
	cached, _ := os.ReadFile(path)
	if !valid(string(cached), user, signer) {
		result, err := post(origin, "sign", "ictp-ssh-v1\n"+ip+"\n"+user, map[string]any{"ip": ip, "user": user}, signer)
		if err != nil {
			return err
		}
		text := result.Certificate
		if !valid(text, user, signer) {
			return errors.New("收到的证书无效或即将过期")
		}
		if err := replaceFile(path, []byte(text), 0600); err != nil {
			return err
		}
	}
	if mode == "cert" {
		return nil
	}
	cmd := exec.Command("ssh", "-o", "IdentitiesOnly=yes", "-o", "PreferredAuthentications=publickey",
		"-o", `CertificateFile="`+filepath.ToSlash(path)+`"`, "-i", identity, "-l", user, ip)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	return cmd.Run()
}

func parseTarget(target string) (string, string, error) {
	user, host, _ := strings.Cut(target, "@")
	addr, err := netip.ParseAddr(host)
	if err != nil || addr.Zone() != "" || !account.MatchString(user) || (!netip.MustParsePrefix("100.64.0.0/10").Contains(addr) && !netip.MustParsePrefix("fd7a:115c:a1e0::/48").Contains(addr)) {
		return "", "", errors.New("无效的 SSH 目标")
	}
	return user, addr.String(), nil
}

func cacheName(origin, user, ip string) string {
	return fmt.Sprintf("%x-cert.pub", sha256.Sum256([]byte(origin+"|"+user+"@"+ip)))
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			os.Exit(exit.ExitCode())
		}
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
