// Headless render harness: builds the viewer, serves it, screenshots review views,
// and optionally exports the model as GLB. Uses the pre-installed Chromium.
import { chromium } from "playwright-core";
import { spawn, execSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const exportGlb = args.includes("--export-glb");
const outDir = args.find((a) => a.startsWith("--out-dir="))?.split("=")[1]
  ?? resolve(root, "pipeline/handgun/renders");
const views = (args.find((a) => a.startsWith("--views="))?.split("=")[1] ?? "side,orbit1,orbit2").split(",");

execSync("npx vite build", { cwd: root, stdio: "inherit" });

const server = spawn("npx", ["vite", "preview", "--port", "4173", "--strictPort"], {
  cwd: root,
  stdio: "pipe",
});
await new Promise((res, rej) => {
  server.stdout.on("data", (d) => { if (String(d).includes("4173")) res(); });
  server.on("error", rej);
  setTimeout(res, 4000);
});

const browser = await chromium.launch({
  executablePath: "/opt/pw-browsers/chromium",
  args: ["--no-sandbox", "--enable-unsafe-swiftshader"],
});
try {
  const page = await browser.newPage({ viewport: { width: 888, height: 592 } });
  page.on("pageerror", (e) => console.error("PAGE ERROR:", e.message));
  page.on("console", (m) => { if (m.type() === "error") console.error("CONSOLE:", m.text()); });
  await page.goto("http://localhost:4173/?view=side", { waitUntil: "load" });
  await page.waitForFunction("window.__ready === true", { timeout: 20000 });

  mkdirSync(outDir, { recursive: true });
  for (const view of views) {
    await page.evaluate((v) => window.renderView(v), view);
    const canvas = await page.$("canvas");
    await canvas.screenshot({ path: resolve(outDir, `${view}.png`) });
    console.log("wrote", resolve(outDir, `${view}.png`));
  }

  if (exportGlb) {
    const b64 = await page.evaluate(() => window.exportGLB());
    const glbPath = resolve(root, "exports/hi-power-handgun.glb");
    mkdirSync(dirname(glbPath), { recursive: true });
    writeFileSync(glbPath, Buffer.from(b64, "base64"));
    console.log("wrote", glbPath, Buffer.from(b64, "base64").length, "bytes");
  }
} finally {
  await browser.close();
  server.kill();
}
