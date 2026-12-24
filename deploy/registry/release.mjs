// Only the publisher has the private key. Commit the signed manifest with the tag.
import { createHash, createPublicKey, sign, verify } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [notes, extra] = process.argv.slice(2);
if (!notes?.trim() || extra !== undefined)
  throw Error('Usage: node deploy/registry/release.mjs "release notes"');
const version = readFileSync("client/Cargo.toml", "utf8").match(
  /^version = "(\d+\.\d+\.\d+)"/m,
)[1];
const file = `ICTP2P-${version}-Windows-x64.zip`;
// Sign exactly the versioned candidate ZIP that was tested locally.
const zip = readFileSync(`artifacts/${file}`);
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
console.log(version, sha256);
