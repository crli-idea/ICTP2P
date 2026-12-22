package main

import (
	"bytes"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"

	"golang.org/x/crypto/ssh"
)

func replaceFile(path string, data []byte, mode os.FileMode) error {
	if previous, err := os.ReadFile(path); err == nil && bytes.Equal(previous, data) {
		return nil
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".ictp-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = f.Write(data)
	if err = errors.Join(err, f.Chmod(mode), f.Close()); err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}

func executable() (string, error) {
	path, err := os.Executable()
	if err != nil {
		return "", err
	}
	return shellPath(path)
}

func shellPath(path string) (string, error) {
	path = filepath.ToSlash(path)
	// Windows OpenSSH 9.5 does not support nested quotes in Match exec.
	if runtime.GOOS == "windows" {
		if !regexp.MustCompile(`^[a-zA-Z]:/[a-zA-Z0-9_./-]+$`).MatchString(path) {
			return "", errors.New("Windows OpenSSH 需要无空格的英文路径，请手动安装后运行 ictp-ssh config")
		}
		return path, nil
	}
	if strings.ContainsAny(path, "'\"%\\\r\n") {
		return "", errors.New("程序路径含不支持的 SSH 配置字符")
	}
	return "'" + path + "'", nil
}

func stanza(exe, user, ip, cache string) string {
	return fmt.Sprintf("Match originalhost %s user %s exec \"%s cert %s@%s\"\n    IdentityFile ~/.ssh/ictp/identity\n    CertificateFile ~/.ssh/ictp/%s\n    IdentitiesOnly yes\nMatch all\n", ip, user, exe, user, ip, cache)
}

// Never expand user-controlled %h or %r inside the shell. Refresh the
// exact list of approved endpoints before OpenSSH reads the nested Include.
func automatic(exe string) string {
	var patterns []string
	for i := 64; i <= 127; i++ {
		patterns = append(patterns, fmt.Sprintf("100.%d.*", i))
	}
	patterns = append(patterns, "fd7a:115c:a1e0:*")
	return fmt.Sprintf("Match originalhost %s exec \"%s sync\"\n    Include ictp/targets.conf\nMatch all\n", strings.Join(patterns, ","), exe)
}

func syncTargets(dir, origin string, signer ssh.Signer) error {
	path := filepath.Join(dir, "targets.conf")
	result, err := post(origin, "targets", "ictp-ssh-targets-v1", map[string]any{}, signer)
	if err != nil {
		// Keep the last exact matches for still-valid cached certificates.
		if _, statErr := os.Stat(path); statErr == nil {
			return nil
		}
		return err
	}
	exe, err := executable()
	if err != nil {
		return err
	}
	sort.Strings(result.Targets)
	var config strings.Builder
	for _, target := range result.Targets {
		user, ip, err := parseTarget(target)
		if err != nil {
			return err
		}
		config.WriteString(stanza(exe, user, ip, cacheName(origin, user, ip)))
	}
	return replaceFile(path, []byte(config.String()), 0600)
}

func setup(dir, origin, ip, code string) error {
	if _, err := exec.LookPath("ssh"); err != nil {
		return errors.New("请先安装 OpenSSH 客户端")
	}
	if _, _, err := parseTarget("source@" + ip); err != nil {
		return err
	}
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return err
	}
	local := false
	for _, network := range addrs {
		if prefix, err := netip.ParsePrefix(network.String()); err == nil && prefix.Addr().String() == ip {
			local = true
		}
	}
	if !local {
		return errors.New("本机没有 " + ip + "，请先连接 Tailscale 并确认选择了正确的来源设备")
	}
	name := "ictp-ssh"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	dest := filepath.Join(dir, name)
	exe, err := shellPath(dest)
	if err != nil {
		return err
	}
	config := filepath.Join(filepath.Dir(dir), "config")
	if info, err := os.Lstat(config); err == nil && !info.Mode().IsRegular() {
		return errors.New("SSH 配置是链接或特殊文件，请改用手动配置")
	}
	old, err := os.ReadFile(config)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if bytes.Contains(old, []byte{0}) {
		return errors.New("请先将 SSH 配置转为 UTF-8")
	}
	if err := initialize(dir, origin); err != nil {
		return err
	}
	origin = strings.TrimSuffix(origin, "/")
	raw, err := os.ReadFile(filepath.Join(dir, "identity"))
	if err != nil {
		return err
	}
	signer, err := ssh.ParsePrivateKey(raw)
	if err != nil {
		return err
	}
	file, err := os.Executable()
	if err != nil {
		return err
	}
	bin, err := os.ReadFile(file)
	if err != nil {
		return err
	}
	result, err := post(origin, "enroll", "ictp-ssh-enroll-v1\n"+code+"\n"+ip, map[string]any{"code": code, "ip": ip}, signer)
	if err != nil {
		return err
	}
	if err := replaceFile(dest, bin, 0700); err != nil {
		return err
	}
	if err := replaceFile(filepath.Join(dir, "auto.conf"), []byte(automatic(exe)), 0600); err != nil {
		return err
	}
	const include = "Include ictp/auto.conf\n"
	bom := []byte{0xef, 0xbb, 0xbf}
	text := bytes.TrimPrefix(old, bom)
	if !bytes.HasPrefix(text, []byte(include)) {
		if len(old) > 0 {
			b, err := os.CreateTemp(dir, "config.backup-*")
			if err != nil {
				return err
			}
			_, err = b.Write(old)
			if err = errors.Join(err, b.Close()); err != nil {
				return err
			}
			fmt.Println("原配置已备份到", b.Name())
		}
		if current, err := os.ReadFile(config); (err != nil && !errors.Is(err, os.ErrNotExist)) || !bytes.Equal(current, old) {
			return errors.New("SSH 配置已被修改，请重新安装")
		}
		if err := replaceFile(config, append([]byte(include), text...), 0600); err != nil {
			return err
		}
	}
	fmt.Println("已配置 OpenSSH，来源公钥指纹", ssh.FingerprintSHA256(signer.PublicKey()))
	if !result.Registered {
		fmt.Println("请在管理页刷新 SSH 授权，核对指纹并批准登记。")
	}
	fmt.Println("授权后可直接运行 ssh 用户名@虚拟IP")
	return nil
}
