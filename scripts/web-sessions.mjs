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
export function verifyNativeSSH(url, account, revoke) {
  return withDevice(url, async (page) => {
    await page.locator(".tile.native-ssh").click();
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
  });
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
