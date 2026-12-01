import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { once } from "node:events";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

export const publicFiles = {
  "/index.html": "text/html",
  "/styles.css": "text/css",
  "/app.js": "text/javascript",
};
export function regular(root, name) {
  const file = path.join(root, name);
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isFile() || info.nlink !== 1 || info.size > 128 * 1024)
    throw Error("Unexpected file: " + name);
  return fs.readFileSync(file, "utf8");
}
export async function serve(root) {
  const server = http.createServer((req, res) => {
    let url = new URL(req.url, "http://localhost").pathname;
    if (url === "/") url = "/index.html";
    if (!Object.hasOwn(publicFiles, url)) {
      res.writeHead(404).end();
      return;
    }
    try {
      const content = regular(root, url.slice(1));
      if (content === null) {
        res.writeHead(404).end();
        return;
      }
      res
        .writeHead(200, {
          "Content-Type": publicFiles[url] + "; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy":
            "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'none'; base-uri 'none'; form-action 'none'",
        })
        .end(content);
    } catch {
      res.writeHead(500).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { url: "http://127.0.0.1:" + server.address().port, close: () => server.close() };
}

export async function verifyBrowser(root, artifacts, stage) {
  const app = await serve(root);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const results = [];
  try {
    for (const [device, width, height] of [
      ["desktop", 1440, 960],
      ["mobile", 390, 844],
    ]) {
      const context = await browser.newContext({
        viewport: { width, height },
        serviceWorkers: "block",
        deviceScaleFactor: 1,
      });
      try {
        await context.route("**/*", (route) =>
          new URL(route.request().url()).origin === app.url ? route.continue() : route.abort(),
        );
        const page = await context.newPage();
        const errors = [];
        page.on("pageerror", (e) => errors.push(e.message));
        const checks = [];
        const passed = (name) => checks.push(name);
        page.setDefaultTimeout(6000);
        await page.goto(app.url);
        await page.getByRole("heading", { name: "Reading Room", exact: true }).waitFor();
        for (const name of ["The Dispossessed", "Invisible Cities", "Beloved"])
          await page.getByText(name, { exact: true }).first().waitFor();
        passed("heading and three seed books");
        const textbox = page.getByRole("textbox", { name: "Book title", exact: true });
        const add = page.getByRole("button", { name: "Add book", exact: true });
        await textbox.fill("A Room of One’s Own");
        await add.click();
        await page.getByText("A Room of One’s Own", { exact: true }).first().waitFor();
        passed("add book");
        if (stage === "change") {
          const toggle = page.getByRole("checkbox", { name: /Invisible Cities/i });
          await toggle.check();
          for (const [name, showsRead, showsUnread] of [
            ["Read", true, false],
            ["Unread", false, true],
            ["All", true, true],
          ]) {
            const button = page.getByRole("button", { name, exact: true });
            await button.click();
            await page.waitForFunction(
              () => document.querySelector('[aria-pressed="true"]') !== null,
            );
            assert.equal(await button.getAttribute("aria-pressed"), "true");
            assert.equal(
              await page.getByText("Invisible Cities", { exact: true }).first().isVisible(),
              showsRead,
            );
            assert.equal(
              await page.getByText("Beloved", { exact: true }).first().isVisible(),
              showsUnread,
            );
          }
          passed("mark read and all three filters");
          await page.reload();
          await page.getByText("A Room of One’s Own", { exact: true }).first().waitFor();
          assert.equal(
            await page.getByRole("checkbox", { name: /Invisible Cities/i }).isChecked(),
            true,
          );
          passed("reload preserves title and read status");
        }
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
          true,
        );
        passed("no horizontal overflow");
        await page.screenshot({
          path: path.join(artifacts, stage + "-" + device + ".png"),
          fullPage: true,
          animations: "disabled",
        });
        assert.deepEqual(errors, []);
        passed("no page errors");
        results.push({ device, width, height, checks });
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
    app.close();
  }
  return results;
}

export async function captureVisualChallenge(root, folder) {
  const { randomInt } = await import("node:crypto");
  const title = "Atlas " + randomInt(100000, 1000000);
  const filename = "visual-review.png";
  const app = await serve(root);
  try {
    const browser = await chromium.launch({ channel: "chrome" });
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await page.route("**/*", (route) =>
        new URL(route.request().url()).origin === app.url ? route.continue() : route.abort(),
      );
      await page.goto(app.url);
      await page.getByRole("textbox", { name: "Book title", exact: true }).fill(title);
      await page.getByRole("button", { name: "Add book", exact: true }).click();
      await page.getByText(title, { exact: true }).waitFor();
      await page.screenshot({
        path: path.join(folder, filename),
        fullPage: true,
        animations: "disabled",
      });
    } finally {
      await browser.close();
    }
  } finally {
    app.close();
  }
  return { title, filename };
}
