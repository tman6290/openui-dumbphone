// Records the demo video by driving the real simulator against the running server.
// Nothing is faked: every screen comes back from POST /ussd while this script types.
//
//   npm start                      (in one terminal, with a model key in .env)
//   node scripts/record.mjs        (writes demo.mp4)
import puppeteer from "puppeteer-core";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

const URL_ = process.env.DEMO_URL ?? "http://localhost:3000/?rec";
const OUT = process.env.DEMO_OUT ?? "demo";
const CHROME = process.env.CHROME_PATH ?? ["/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"].find(existsSync);

const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox", "--window-size=1920,1080", "--hide-scrollbars"] });
const page = await browser.newPage();
await page.setViewport({ width: 1920, height: 1080 });
await page.goto(URL_, { waitUntil: "networkidle0" });
await page.evaluate(() => document.fonts.ready);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const body = () => page.$eval("#view", (v) => [...v.querySelectorAll(".ln")].map((l) => l.textContent).join("\n") || v.textContent);
const caption = (html) => { stamp(html.replace(/<[^>]+>/g, "")); return page.evaluate((h) => window.setCaption(h), html); };
const key = async (k, pause = 260) => { await page.keyboard.press(k); await sleep(pause); };
const type = async (text, per = 150) => { for (const ch of text) await key(ch, per); };
const send = () => key("Enter", 0);
/** Wait until the handset shows a reply that is not the "running" screen and contains `text`. */
const screen = (text, timeout = 30000) =>
  page.waitForFunction((t) => { const v = document.getElementById("view"); return !v.classList.contains("center") && v.textContent.includes(t); }, { timeout }, text);
const waitModel = () => page.waitForFunction(() => !document.body.classList.contains("live"), { timeout: 60000 });
/** Wait for the model. If the phone got a partial screen meanwhile, press 9 for the rest, as a caller would. */
const done = async () => {
  for (let i = 0; i < 4; i++) {
    await sleep(350);
    await waitModel();
    const text = await body();
    if (!/Press 9 for your answer|\n\.\.\.\n/.test(text)) return;
    await sleep(700);
    await key("9", 450); await send();
    await sleep(400);
    await screen("");
  }
};
/** Press the digit of the first option whose label matches. */
const pick = async (re) => {
  const text = await body();
  const line = text.split("\n").find((l) => /^\d\./.test(l) && re.test(l));
  if (!line) throw new Error(`No option matching ${re} in:\n${text}`);
  await key(line[0], 500);
  await send();
};

// Frames are captured on the wall clock and piped to ffmpeg, so the video runs in real time.
const FPS = 12;
const ffmpeg = spawn("ffmpeg", ["-y", "-loglevel", "error", "-f", "image2pipe", "-framerate", String(FPS), "-c:v", "mjpeg", "-i", "-",
  "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "20", "-r", "24", "-movflags", "+faststart", `${OUT}.mp4`], { stdio: ["pipe", "inherit", "inherit"] });
let recording = true, written = 0;
const t0 = Date.now();
const capture = (async () => {
  while (recording) {
    const shot = await page.screenshot({ type: "jpeg", quality: 88, optimizeForSpeed: true });
    const due = Math.max(1, Math.floor(((Date.now() - t0) / 1000) * FPS) - written);
    for (let i = 0; i < due; i++) ffmpeg.stdin.write(shot);
    written += due;
    await sleep(Math.max(0, 1000 / FPS - 40));
  }
})();
const stamp = (label) => console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s ${label}`);

await caption("This phone has <em>no apps, no browser, no internet</em>.");
await sleep(2400);
await caption("It can still dial a code. So that is where the AI answers.");
await type("*384#", 230);
await sleep(300); await send();
await screen("1.");
await sleep(1400);

await caption("The model replies in <em>OpenUI Lang</em>. Standard component library. No special phone format.");
await pick(/weekend/i);
await screen("0.Back");
await done();
await sleep(2200);
await caption("Tabs, steps and cards become <em>numbered menus</em>. Same response as the browser on the right.");
await pick(/sat|day 1|fri/i).catch(() => key("1").then(send));
await sleep(2300);
if (/^1\./m.test(await body())) { await key("1", 500); await send(); await sleep(2600); }

await caption("Forms ask <em>one field per screen</em>. Watch the browser form fill in from the keypad.");
await type("00", 200); await send();
await screen("1.");
await sleep(500);
await pick(/bill/i);
await screen("");
await done();
await sleep(1200);
// Some answers open the form at once; others list it as an option first.
if (!/^\d+\/\d+ /.test(await body())) { await pick(/split|calc|start|enter|bill/i); await sleep(1200); }
// Answer whatever the model asks: numbers for typed fields, option 2 for choices.
for (let i = 0; i < 8; i++) {
  const q = await body();
  if (!/^\d+\/\d+ /.test(q)) break;
  if (/^1\./m.test(q)) {
    // A choice field: prefer the plain answer (10% tip, equal split), else the first option.
    const line = q.split("\n").find((l) => /^\d\./.test(l) && /10 ?%|equal|even/i.test(l));
    await key(line ? line[0] : "1", 450);
  }
  else await type(/people|friend|split|many|guests|diners/i.test(q) ? "4" : /tip|%/i.test(q) ? "10" : "120", 260);
  await send();
  await sleep(1100);
}
await sleep(900);
await caption("Every screen fits <em>160 characters</em>. Every keypress is one USSD round trip.");
await key("1", 500); await send();
await screen("0.Back");
await done();
await sleep(2600);

await caption("Or type any question. The answer streams in as menus.");
await type("best cheap eats in rome", 85);
await sleep(300); await send();
await screen("0.Back");
await done();
await sleep(2800);

await caption("<em>Revive: AI on a dumb phone.</em> Built with OpenUI. Generative UI for the phones a chat window cannot reach.");
await sleep(3000);

recording = false;
await capture;
ffmpeg.stdin.end();
await new Promise((r) => ffmpeg.on("close", r));
await browser.close();
stamp(`wrote ${OUT}.mp4`);
