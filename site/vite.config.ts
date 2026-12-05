import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

// Landing page at "/". Shares the app's design system (tokens, fonts, buttons) from ../app/src.
export default defineConfig({
  base: "/",
  resolve: { alias: { "@app": fileURLToPath(new URL("../app/src", import.meta.url)) } },
  server: { fs: { allow: [".."] } },
  build: { sourcemap: false, target: "es2022" },
});
