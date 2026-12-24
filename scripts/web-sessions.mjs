import { createRequire } from "node:module";
import assert from "node:assert/strict";
const { chromium } = createRequire(
  new URL("../client/web/package.json", import.meta.url),
)("playwright-core");
async function withDevice(url, check) {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await browser.newPage({
      viewport: { width: 1420, height: 960 },
    });
    page.setDefaultTimeout(25000);
    await page.goto(url);
    await page.locator(".devices button").first().click();
    await check(page);
  } finally {
    await browser.close();
  }
}
// Capture only this test page's clipboard writes. Never replace the user's clipboard.
async function browserLink(url) {
  const source = await chromium.launch({ channel: "msedge", headless: true });
  try {
    const page = await source.newPage();
    page.setDefaultTimeout(15000);
    await page.goto(url);
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async (text) => {
            window.testLink = text;
          },
        },
      });
    });
    await page.getByRole("button", { name: "在其他浏览器打开" }).click();
    await page.getByRole("button", { name: "复制一次性链接" }).click();
    const link = await page.evaluate(() => window.testLink);
    assert.ok(new URL(link).origin === new URL(url).origin);
    assert.ok(!link.includes(new URL(url).hash.slice(1)));
    return link;
  } finally {
    await source.close();
  }
}
export async function verifyNativeSSH(url, account, revoke) {
  const link = await browserLink(url);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await browser.newPage({
      viewport: { width: 1420, height: 960 },
    });
    page.setDefaultTimeout(25000);
    await page.goto(link);
    await page.getByRole("heading", { name: "内置插件" }).waitFor();
    assert.ok(!new URL(page.url()).hash);
    const replay = await browser.newPage();
    await replay.goto(link);
    await replay.getByText(/链接已失效或已使用/).waitFor({ timeout: 5000 });
    await replay.close();
    console.log("PASS Edge to Chrome, one-time link consumed and replay denied");
    await page.locator(".tile.native-ssh").click();
    await page.getByRole("button", { name: "开启本机共享" }).waitFor();
    await page.locator(".ssh-target").click();
    const rows = page.locator(".xterm-rows");
    await rows.waitFor();
    const enter = async (line) => {
      await page.keyboard.type(line, { delay: 12 });
      await page.keyboard.press("Enter");
    };
    try {
      await page.waitForFunction(() =>
        /PS [^\n]*>|连接已结束/.test(
          document.querySelector(".xterm-rows").innerText,
        ),
      );
      assert.ok(!(await rows.innerText()).includes("连接已结束"));
      await enter("whoami");
      await page.waitForFunction(
        (user) =>
          document
            .querySelector(".xterm-rows")
            .innerText.toLowerCase()
            .includes("\\" + user.toLowerCase()),
        account,
      );
      const width = async () => {
        const marker = "size-" + Math.random().toString(16).slice(2, 7);
        await enter(`'${marker}=' + [Console]::WindowWidth`);
        await page.waitForFunction(
          (key) =>
            new RegExp(key + "=\\d+").test(
              document.querySelector(".xterm-rows").innerText,
            ),
          marker,
        );
        return Number(
          (await rows.innerText()).match(new RegExp(marker + "=(\\d+)"))[1],
        );
      };
      const before = await width();
      await page.setViewportSize({ width: 800, height: 650 });
      await page.waitForTimeout(650);
      const after = await width();
      assert.ok(before > after);
      await revoke();
      await page.waitForFunction(() =>
        document.querySelector(".xterm-rows").innerText.includes("连接已结束"),
      );
      console.log(
        `PASS browser embedded SSH, whoami, PTY widths ${before} -> ${after}, live revocation`,
      );
    } catch (e) {
      console.error((await rows.innerText()).trim().slice(-350));
      throw e;
    }
    await page.getByRole("button", { name: "结束连接" }).click();
    await page.locator(".devices button").first().click();
    const tile = page.locator(".tile.native-ssh");
    await tile.getByText("检查授权", { exact: true }).waitFor();
    await tile.click();
    await page.locator(".error").filter({ hasText: "尚未开放内置 SSH" }).waitFor();
    assert.equal(await rows.count(), 0);
    console.log("PASS revoked SSH remains discoverable with access instructions");
  } finally {
    await browser.close();
  }
}
export function verifySSH(url, password, revoke) {
  return withDevice(url, async (page) => {
    for (const ca of [true, false]) {
      await page.locator(".tile.ssh").click();
      const selector = page.locator(".overlay input[type=checkbox]");
      assert.ok(await selector.isChecked());
      if (!ca) await selector.uncheck();
      await page.getByText("打开网页终端", { exact: true }).click();
      const rows = page.locator(".xterm-rows");
      await rows.waitFor();
      if (!ca) {
        await page.waitForFunction(() =>
          /password:/i.test(document.querySelector(".xterm-rows")?.innerText),
        );
        await page.keyboard.type(password);
        await page.keyboard.press("Enter");
      }
      await page.waitForFunction(() =>
        /\$|[~] #/.test(document.querySelector(".xterm-rows")?.innerText),
      );
      const enter = async (text) => {
        await page.keyboard.type(text);
        await page.keyboard.press("Enter");
      };
      await enter("whoami");
      await page.waitForFunction(() =>
        /\ntester\s*\n/.test(document.querySelector(".xterm-rows").innerText),
      );
      await enter("stty size");
      await page.waitForFunction(() =>
        /\d+ \d+/.test(document.querySelector(".xterm-rows").innerText),
      );
      await page.setViewportSize(
        ca ? { width: 800, height: 650 } : { width: 1200, height: 900 },
      );
      await page.waitForTimeout(550);
      await enter("stty size");
      await page.waitForFunction(
        () =>
          new Set(
            document.querySelector(".xterm-rows").innerText.match(/\d+ \d+/g),
          ).size >= 2,
      );
      if (!ca) {
        await revoke();
        await page.waitForFunction(() =>
          document
            .querySelector(".xterm-rows")
            .innerText.includes("连接已结束"),
        );
      }
      await page.getByText("结束连接", { exact: true }).click();
    }
    console.log(
      "PASS Web SSH certificate, password, whoami, remote resize and revocation",
    );
  });
}
// Ubuntu xrdp presents its own login dialog inside the RDP display.
export function verifyDesktop(url, password, marker, verifyAndRevoke) {
  return withDevice(url, async (page) => {
    await page.locator(".tile.rdp").click();
    await page.locator("input[autocomplete=username]").fill("tester");
    await page.locator("input[type=password]").fill(password);
    await page.getByText("登录桌面", { exact: true }).click();
    const canvas = page.locator("canvas");
    await canvas.waitFor({ state: "visible", timeout: 60000 });
    await page.waitForFunction(
      () => {
        const c = document.querySelector("canvas");
        const ctx = c.getContext("2d");
        return (
          new Set(
            new Uint32Array(
              ctx.getImageData(0, 0, c.width, c.height).data.buffer,
            ),
          ).size > 8
        );
      },
      null,
      { timeout: 60000, polling: 1200 },
    );
    const rect = await canvas.boundingBox();
    const clickOffset = (x, y) =>
      canvas.click({
        position: {
          x: (rect.width * (640 + x)) / 1280,
          y: (rect.height * (400 + y)) / 800,
        },
      });
    await clickOffset(0, 65);
    await page.keyboard.type(password, { delay: 35 });
    await clickOffset(10, 170);
    // The test session opens a navy xterm at (80,80). A login screen alone
    // cannot satisfy this check or create the per-run marker on the target.
    await page.waitForFunction(() => {
      const ctx = document.querySelector("canvas").getContext("2d");
      const [r, g, b] = ctx.getImageData(300, 200, 1, 1).data;
      return r < 20 && g < 20 && b > 100;
    });
    await canvas.click({ position: { x: 260, y: 180 } });
    const before = await canvas.screenshot();
    await page.keyboard.type("touch " + marker, { delay: 45 });
    await page.keyboard.press("Enter");
    await page.waitForTimeout(1250);
    assert.ok(
      !before.equals(await canvas.screenshot()),
      "No visible response to input",
    );
    await verifyAndRevoke();
    await canvas.waitFor({ state: "hidden" });
    console.log(
      "PASS xrdp login, browser mouse and keyboard, remote file and revocation",
    );
  });
}
