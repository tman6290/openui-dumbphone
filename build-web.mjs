// Bundles OpenUI's React renderer for the simulator and copies the LCD font.
import { build } from "esbuild";
import { copyFileSync, mkdirSync } from "node:fs";

mkdirSync("public/vendor", { recursive: true });
await build({
  entryPoints: ["web/renderer.tsx"],
  bundle: true,
  minify: true,
  format: "iife",
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".woff": "dataurl", ".woff2": "dataurl", ".svg": "dataurl", ".png": "dataurl" },
  outfile: "public/vendor/openui-react.js",
  logLevel: "warning",
});
copyFileSync("node_modules/@fontsource/vt323/files/vt323-latin-400-normal.woff2", "public/vendor/vt323.woff2");
console.log("built public/vendor");
