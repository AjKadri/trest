import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

// The app reuses the vault client from programs/vault/ts. Dedupe makes those files use this app's copies of the
// Solana libraries (one web3.js, so instanceof checks hold).
export default defineConfig({
  base: "/app/",
  plugins: [react()],
  resolve: {
    alias: { "@vault": fileURLToPath(new URL("../programs/vault/ts", import.meta.url)) },
    dedupe: ["@solana/web3.js", "@ellipsis-labs/rise", "@solana/kit", "@solana/spl-token", "@solana/spl-stake-pool", "buffer"],
  },
  define: { global: "globalThis" },
  server: { fs: { allow: [".."] } },
  build: { sourcemap: false, target: "es2022", chunkSizeWarningLimit: 4000 },
});
