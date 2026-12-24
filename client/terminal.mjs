// One local OpenSSH process per authenticated Rust WebSocket session.
import { createInterface } from "node:readline";
import { join } from "node:path";
import pty from "node-pty";
const lines = createInterface({ input: process.stdin });
let term;
const size = (n, min, max, initial) =>
  Number.isInteger(n) && n >= min && n <= max ? n : initial;
lines.on("line", (line) => {
  const m = JSON.parse(line);
  if (!term) {
    const system = process.env.SystemRoot;
    const exe = join(system, "System32", "OpenSSH", "ssh.exe");
    const args = [
      "-F",
      "none",
      "-tt",
      "-e",
      "none",
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      "StrictHostKeyChecking=accept-new",
      "-o",
      "ConnectTimeout=12",
      "-o",
      "ServerAliveInterval=20",
      "-o",
      "HostKeyAlias=ictp-" + m.id,
      "-o",
      `UserKnownHostsFile="${m.known}"`,
    ];
    if (m.key) args.push("-o", "BatchMode=yes", "-i", m.key);
    else
      args.push(
        "-o",
        "PreferredAuthentications=keyboard-interactive,password",
        "-o",
        "NumberOfPasswordPrompts=2",
      );
    args.push("-p", String(m.port), "-l", m.account, "127.0.0.1");
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([k]) =>
        /^(SystemRoot|windir|ProgramData|USERPROFILE|USERNAME|COMSPEC|TEMP|TMP|APPDATA|LOCALAPPDATA|HOMEDRIVE|HOMEPATH|SystemDrive|ProgramFiles|USERDOMAIN|COMPUTERNAME)$/i.test(
          k,
        ),
      ),
    );
    term = pty.spawn(exe, args, {
      name: "xterm-256color",
      cols: size(m.cols, 10, 500, 86),
      rows: size(m.rows, 3, 240, 24),
      useConpty: true,
      cwd: system,
      env: { ...env, PATH: join(system, "System32"), TERM: "xterm-256color" },
    });
    term.onData((s) => process.stdout.write(s));
    term.onExit(({ exitCode }) => {
      if (exitCode)
        process.stdout.write(
          m.key
            ? "\r\n证书登录失败。请核对目标账号、SSH 插件和目标 sshd 对本网络 CA 的信任。\r\n"
            : "\r\n登录失败。请检查目标 SSH 服务、账号及密码登录策略。\r\n",
        );
      process.exitCode = 0;
      process.stdout.write("", () => process.exit());
    });
  } else if (typeof m.input === "string") term.write(m.input);
  else term.resize(size(m.cols, 10, 500, 86), size(m.rows, 3, 240, 24));
});
lines.on("close", () => {
  term?.kill();
  process.exit();
});
