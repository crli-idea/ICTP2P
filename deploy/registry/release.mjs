// Only the publisher has the private key. Commit the signed manifest with the tag.
import { createHash, createPublicKey, sign, verify } from "node:crypto";
import { readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
const [host, notes] = process.argv.slice(2);
if (!/^[a-z0-9][a-z0-9.-]*$/i.test(host || "") || !notes)
  throw Error("Specify SSH host and release notes");
const version = readFileSync("client/Cargo.toml", "utf8").match(
  /^version = "(\d+\.\d+\.\d+)"/m,
)[1];
const file = `ICTP2P-${version}-Windows-x64.zip`;
const zip = readFileSync("artifacts/ICTP2P-Windows-x64.zip");
const sha256 = createHash("sha256").update(zip).digest("hex");
const manifest = JSON.stringify({ version, sha256, size: zip.length, notes });
const key = readFileSync(
  process.env.ICTP_RELEASE_KEY ||
    join(process.env.LOCALAPPDATA, "ICTP2P-release", "signing.pem"),
);
const signature = sign(null, Buffer.from(manifest), key);
const pub = createPublicKey(key);
if (
  !verify(null, Buffer.from(manifest), pub, signature) ||
  !readFileSync("client/registry.mjs", "utf8").includes(
    pub.export({ type: "spki", format: "der" }).toString("base64"),
  )
)
  throw Error("Unexpected signing key");
const release = "deploy/registry/latest.json";
writeFileSync(
  release,
  JSON.stringify(
    { manifest, signature: signature.toString("base64url") },
    null,
    2,
  ) + "\n",
);
copyFileSync("artifacts/ICTP2P-Windows-x64.zip", `artifacts/${file}`);
const run = (cmd, args) =>
  execFileSync(cmd, args, { stdio: "inherit", windowsHide: true });
const dir = ".local/share/ictp-registry/releases";
run("scp", ["-q", `artifacts/${file}`, `${host}:${dir}/${file}.part`]);
run("scp", ["-q", release, `${host}:${dir}/latest.part`]);
run("ssh", [
  host,
  `set -eu
cd ${dir}
echo '${sha256}  ${file}.part' | sha256sum -c -
if [ -f ${file} ]; then echo '${sha256}  ${file}' | sha256sum -c -; fi
mv ${file}.part ${file}
mv latest.part latest.json`,
]);
console.log(version, sha256);
