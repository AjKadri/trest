import { defineConfig, type Plugin } from "vite";
import { fileURLToPath } from "node:url";
import { COPY } from "../app/src/copy.ts";

// Landing page at "/" and docs page at "/docs/". Both share the app's design system and its copy file from ../app/src.
// {{KEY}} in the HTML is replaced with the shared strings (nested keys as PARENT_CHILD, e.g. MAYA_SOL, DOCS_HOW1), so each
// line is worded once. REWARD_TICK_MAYA fills {perEpoch} from the sample user's deposit and reward rate.
const flat: Record<string, string> = {};
for (const [k, v] of Object.entries(COPY)) {
  if (typeof v === "string") flat[k] = v;
  else for (const [k2, v2] of Object.entries(v)) flat[`${k}_${k2.toUpperCase()}`] = String(v2);
}
const EPOCHS_PER_YEAR = 182.6; // an epoch is about 2 days (https://solana.com/staking)
const perEpoch = (Number(COPY.MAYA.sol) * (parseFloat(COPY.MAYA.apy) / 100)) / EPOCHS_PER_YEAR;
flat.REWARD_TICK_MAYA = COPY.REWARD_TICK.replace("{perEpoch}", perEpoch.toFixed(3));
const copyPlugin = (): Plugin => ({
  name: "trest-copy",
  transformIndexHtml: (html) => html.replace(/\{\{([A-Z0-9_]+)\}\}/g, (m, k) => { if (!(k in flat)) throw new Error(`unknown copy key ${k}`); return flat[k]; }),
});

export default defineConfig({
  base: "/",
  plugins: [copyPlugin()],
  resolve: { alias: { "@app": fileURLToPath(new URL("../app/src", import.meta.url)) } },
  server: { fs: { allow: [".."] } },
  build: {
    sourcemap: false, target: "es2022",
    rollupOptions: { input: { main: fileURLToPath(new URL("index.html", import.meta.url)), docs: fileURLToPath(new URL("docs/index.html", import.meta.url)) } },
  },
});
