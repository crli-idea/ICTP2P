"""Three EasyTier nodes on isolated Docker networks. No host ports or TUN."""
import argparse
import statistics
import sys
import json
import subprocess
import tempfile
import time
import uuid
from contextlib import ExitStack
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'desktop'))
from easytier_dist import install

SAMPLE = {"size": 33554432, "sha256": "1cbd22e11bc209926b1e050d644779ba4105d7a023109c3b78bb35edf5c7c292"}
OPENSSH = "lscr.io/linuxserver/openssh-server@sha256:a4fbc36e47f31ff1c2283d010e71f8b6579e546b4cba90dde14610eeb710dc05"


def docker(*args, stdin=None):
    return subprocess.run(["docker", *args], input=stdin, stdout=subprocess.PIPE,
                          encoding="utf8", check=True, timeout=60).stdout.strip()


def run(name, *args):
    return docker("exec", name, *args)


def peer(name, address):
    rows = json.loads(run(name, "/et/easytier-cli", "-o", "json", "peer"))
    return next((row for row in rows if row["ipv4"] == address), {})


def wait_route(a, b, direct):
    for _ in range(40):
        rows = [peer(a, "10.203.0.2"), peer(b, "10.203.0.1")]
        if all(item.get("cost") == "p2p" and item["tunnel_proto"] == "udp"
               if direct else item.get("cost", "").lower().startswith("relay") for item in rows):
            return
        time.sleep(0.35)
    raise RuntimeError(f"Unexpected peer routes: {rows}")


def http(name, port, path="manifest", blocked=False):
    # A failed Docker command, an absent local listener or HTTP error is a test failure.
    code = """
    const [port,path,blocked] = process.argv.slice(1);
    const res = await fetch(`http://127.0.0.1:${port}/${path}`, {
      signal: AbortSignal.timeout(blocked === 'yes' ? 4000 : 30000)
    }).catch(err => {
      if (blocked === 'yes' && (err.name === 'TimeoutError' ||
          ['ECONNRESET','UND_ERR_SOCKET'].includes(err.cause?.code))) {
        console.log('blocked');
        process.exit(0);
      }
      throw err;
    });
    if (blocked === 'yes' || res.status !== 200) throw Error('Unexpected HTTP response '+res.status);
    if (path === 'manifest') console.log(JSON.stringify(await res.json()));
    else {
      const {createHash} = await import('node:crypto');
      const hash = createHash('sha256');
      let size = 0;
      for await (const chunk of res.body) { size += chunk.length; hash.update(chunk); }
      console.log(JSON.stringify({size, sha256:hash.digest('hex')}));
    }
    """
    result = run(name, "node", "--input-type=module", "-e", code, str(port), path,
                 "yes" if blocked else "no")
    if not (result == "blocked" if blocked else json.loads(result) == SAMPLE):
        raise RuntimeError(f"Unexpected HTTP result: {result}")


def ssh_check(a, b, cleanup):
    # Share each endpoint's network namespace. Only public material crosses
    # the fixture boundary. The harness stands in for pairing and approval.
    client, server = a + "-ssh", b + "-ssh"
    for name, endpoint in [(client, a), (server, b)]:
        docker("run", "-d", "--name", name, "--network", "container:" + endpoint,
               "--tmpfs", "/lab:mode=0700", "--entrypoint", "/bin/sleep", OPENSSH, "150")
        cleanup.callback(docker, "rm", "-fv", name)

    def write(name, path, text):
        docker("exec", "-i", name, "tee", "/lab/" + path, stdin=text + "\n")

    for name, key in [(server, "ca"), (server, "host"), (client, "user")]:
        run(name, "ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", "/lab/" + key)
    write(client, "known_hosts", "[127.0.0.1]:12222 " + run(server, "cat", "/lab/host.pub"))
    run(server, "adduser", "-D", "-s", "/bin/sh", "tester")
    docker("exec", "-i", server, "chpasswd", stdin="tester:" + uuid.uuid4().hex + "\n")
    write(server, "sshd_config", """ListenAddress 127.0.0.1
Port 2222
HostKey /lab/host
TrustedUserCAKeys /lab/ca.pub
AuthorizedKeysFile none
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
DisableForwarding yes
AllowUsers tester
LogLevel VERBOSE""")
    run(server, "/usr/sbin/sshd.pam", "-t", "-f", "/lab/sshd_config")
    docker("exec", "-d", server, "/usr/sbin/sshd.pam", "-D", "-E", "/lab/log", "-f", "/lab/sshd_config")
    for _ in range(30):
        if run(server, "awk", '$2=="0100007F:08AE" && $4=="0A" {print "up"}', "/proc/net/tcp"):
            break
        time.sleep(0.1)
    ssh = ["docker", "exec", client, "ssh", "-F", "/dev/null", "-i", "/lab/user",
           "-p", "12222", "-o", "UserKnownHostsFile=/lab/known_hosts", "-o", "StrictHostKeyChecking=yes",
           "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "ConnectTimeout=8",
           "tester@127.0.0.1", "id -un"]
    rejected = subprocess.run(ssh, capture_output=True, encoding="utf8", timeout=15)
    if rejected.returncode != 255 or "Permission denied (publickey)" not in rejected.stderr:
        raise RuntimeError("Expected unsigned key rejection: " + rejected.stderr)
    write(server, "user.pub", run(client, "cat", "/lab/user.pub"))
    run(server, "ssh-keygen", "-q", "-s", "/lab/ca", "-I", "lab-a", "-n", "tester",
        "-V", "-5s:+5m", "/lab/user.pub")
    write(client, "user-cert.pub", run(server, "cat", "/lab/user-cert.pub"))
    if subprocess.check_output(ssh, encoding="utf8", timeout=15).strip() != "tester":
        raise RuntimeError("Unexpected SSH account")
    log = run(server, "cat", "/lab/log")
    if not any("Accepted publickey for tester from 127.0.0.1 " in line and "ED25519-CERT" in line
               for line in log.splitlines()):
        raise RuntimeError("Expected loopback SSH certificate login")
    print("PASS: unsigned key denied, B-issued certificate accepted, sshd saw 127.0.0.1", flush=True)


def speed(a, b, image, quic):
    results = []
    for latency, loss, rate in [(0, 0, 0), (15, 0, 20), (15, 0.5, 0), (40, 1, 0)]:
        if latency:
            for endpoint in (a, b):
                docker("run", "--rm", "--cap-drop=ALL", "--cap-add=NET_ADMIN",
                       "--network", "container:" + endpoint, image, "tc", "qdisc",
                       "replace", "dev", "eth0", "root", "netem", "delay", f"{latency}ms",
                       "loss", f"{loss}%", *(["rate", f"{rate}mbit"] if rate else []))
        samples = []
        for _ in range(3):
            output = run(a, "node", "--input-type=module", "-e", """
              const started=performance.now();
              const r=await fetch('http://127.0.0.1:18880/sample.bin',
                {headers:{Range:'bytes=0-1048575'},signal:AbortSignal.timeout(45000)});
              const bytes=Buffer.from(await r.arrayBuffer());
              const ms=performance.now()-started;
              if(r.status!==206 || bytes.length!==1048576 || bytes.some((n,i)=>n!==i%251))
                throw Error('Wrong payload');
              console.log(ms);
            """)
            samples.append(round(float(output), 2))
        row = dict(quic=quic, delay_ms_per_direction=latency, loss_pct=loss, limit_mbps=rate,
                   samples_ms=samples, median_mbps=round(8388.608 / statistics.median(samples), 2))
        print(row, flush=True)
        results.append(row)
    return results


def scenario(directory, mode, image, quic=False, benchmark=False):
    direct = mode == "direct"
    prefix = "ictp-et-" + uuid.uuid4().hex[:8]
    seed, a, b = [prefix + "-" + suffix for suffix in ("seed", "a", "b")]
    net_a = prefix + "-left"
    net_b = net_a if direct else prefix + "-right"
    print(f"Starting {mode} ...", flush=True)
    with ExitStack() as cleanup:
        for net in sorted({net_a, net_b}):
            docker("network", "create", "--internal", net)
            cleanup.callback(docker, "network", "rm", net)

        def start(name, net, *flags):
            docker("run", "-d", "--name", name, "--hostname", name, "--network", net,
                   "--cap-drop=ALL", "--dns", "127.0.0.1", "-v", f"{directory}:/et:ro",
                   image, "/et/easytier-core", "--rpc-portal", "127.0.0.1:15888",
                   "--no-tun", "--use-smoltcp", "--disable-ipv6", "--disable-upnp",
                   "--stun-servers", "--listeners", "udp://0.0.0.0:11010", *flags)
            cleanup.callback(docker, "rm", "-fv", name)

        start(seed, net_a, "--network-name", "seed", "--network-secret", uuid.uuid4().hex,
              "--relay-all-peer-rpc", "--relay-network-whitelist",
              *(["lab"] if mode == "relay" else ["--disable-relay-data"]))
        if not direct:
            docker("network", "connect", net_b, seed)
        addresses = json.loads(docker("inspect", "-f", "{{json .NetworkSettings.Networks}}", seed))
        secret = uuid.uuid4().hex
        for i, (name, net) in enumerate([(a, net_a), (b, net_b)], 1):
            extra = ["--p2p-only"] if direct else ["--disable-p2p"]
            if quic:
                extra += ["--enable-quic-proxy"]
            if name == a:
                extra += ["--port-forward", "tcp://127.0.0.1:18880/10.203.0.2:8790",
                          "tcp://127.0.0.1:12222/10.203.0.2:2222"]
            start(name, net, "--network-name", "lab", "--network-secret", secret,
                  "--ipv4", f"10.203.0.{i}", "--peers", f"udp://{addresses[net]['IPAddress']}:11010",
                  "--tcp-whitelist", "8790,2222", "--disable-relay-data", *extra)
        docker("exec", "-d", b, "node", "/et/origin.mjs")
        wait_route(a, b, direct)
        http(b, 8790)
        if direct:
            docker("stop", "-t", "1", seed)
            http(a, 18880, "sample.bin")
            wait_route(a, b, True)
            print("PASS: seed offline, UDP P2P, 32 MiB + SHA-256", flush=True)
            if quic and 'Quic' not in run(a, '/et/easytier-cli', 'proxy'):
                raise RuntimeError("QUIC proxy was not active")
            if benchmark:
                return speed(a, b, image, quic)
            ssh_check(a, b, cleanup)
        else:
            http(a, 18880, blocked=mode == "blocked")
            wait_route(a, b, False)
            print(f"PASS: separate networks, HTTP {mode}", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument('--speed', action='store_true')
    args = parser.parse_args()
    artifacts = ROOT / "artifacts"
    artifacts.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=artifacts, prefix="et-") as temp:
        install('linux-x86_64', Path(temp))
        (Path(temp) / "origin.mjs").write_bytes((ROOT / "scripts/container-lab-origin.js").read_bytes())
        image = "ictp2p-node:mesh" if docker("images", "-q", "ictp2p-node:mesh") else "node:22-alpine"
        if args.speed:
            if image == 'node:22-alpine':
                raise RuntimeError('Build ictp2p-node:mesh first. The speed test needs tc netem.')
            results = []
            for quic in (False, True):
                results.extend(scenario(Path(temp), "direct", image, quic, True))
            (artifacts / 'easytier-speed.json').write_text(json.dumps(results, indent=2))
        else:
            for case in ("direct", "relay", "blocked"):
                scenario(Path(temp), case, image, quic=case != "relay")
