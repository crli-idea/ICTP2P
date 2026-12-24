import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";

const guest = spawn("./ictp-client", [], { stdio: ["ignore", "pipe", "inherit"] });
const [line] = await once(createInterface({ input: guest.stdout }), "line");
const url = new URL(line);
if (url.hostname !== "127.0.0.1" || url.protocol !== "http:") {
  guest.kill();
  throw Error("Expected a local panel");
}
spawn("/system/bin/am", [
  "start", "-a", "android.intent.action.VIEW", "-d", url.href,
  "-n", "org.chromium.webview_shell/.WebViewBrowserActivity",
], { stdio: "ignore" });
