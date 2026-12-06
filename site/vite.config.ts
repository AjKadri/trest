import { defineConfig, type Plugin } from "vite";
import { fileURLToPath } from "node:url";
import { COPY } from "../app/src/copy.ts";

// Landing page at "/". Shares the app's design system (tokens, fonts, buttons) and its copy file from ../app/src.
// {{KEY}} (and {{MAYA_KEY}}) in index.html are replaced with the shared strings, so each limit is worded once.
const flat: Record<string, string> = {};
for (const [k, v] of Object.entries(COPY)) {
  if (typeof v === "string") flat[k] = v;
  else for (const [k2, v2] of Object.entries(v)) flat[`${k}_${k2.toUpperCase()}`] = String(v2);
}
const copyPlugin = (): Plugin => ({
  name: "trest-copy",
  transformIndexHtml: (html) => html.replace(/\{\{([A-Z0-9_]+)\}\}/g, (m, k) => { if (!(k in flat)) throw new Error(`unknown copy key ${k}`); return flat[k]; }),
});

export default defineConfig({
  base: "/",
  plugins: [copyPlugin()],
  resolve: { alias: { "@app": fileURLToPath(new URL("../app/src", import.meta.url)) } },
  server: { fs: { allow: [".."] } },
  build: { sourcemap: false, target: "es2022" },
});
