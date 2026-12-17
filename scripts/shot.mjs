import puppeteer from "puppeteer-core";
const [,, out, ...keys] = process.argv;
const b = await puppeteer.launch({ executablePath: "/usr/bin/google-chrome", args: ["--no-sandbox"], headless: true });
const p = await b.newPage();
await p.setViewport({ width: 1600, height: 900 });
if (process.env.SHOT_DARK) await p.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
p.on("pageerror", (e) => console.log("PAGEERROR", e.message));
p.on("console", (m) => { if (m.type() === "error") console.log("CONSOLE", m.text()); });
await p.goto(process.env.SHOT_URL ?? "http://localhost:3111/", { waitUntil: "networkidle0" });
for (const k of keys) {
  if (k.startsWith("wait")) { await new Promise(r => setTimeout(r, Number(k.slice(4)))); continue; }
  if (k.startsWith("shot:")) { await p.screenshot({ path: k.slice(5) }); continue; }
  if (k.length > 1 && !["Enter","Backspace","Escape"].includes(k)) await p.keyboard.type(k, { delay: 20 }); else await p.keyboard.press(k);
  await new Promise(r => setTimeout(r, 120));
}
await new Promise(r => setTimeout(r, 600));
await p.screenshot({ path: out });
await b.close();
