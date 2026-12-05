import "./polyfills.ts";
import "./styles.css";
import { createRoot } from "react-dom/client";
import { loadFonts } from "./fonts.ts";

// Render once the fonts are ready (max 800 ms; after that the fallback stays, no swap), then load the app after the
// Buffer polyfill is installed (Solana libraries need it at import time).
Promise.all([Promise.race([loadFonts(), new Promise((r) => setTimeout(r, 800))]), import("./App.tsx")])
  .then(([, { default: App }]) => createRoot(document.getElementById("root")!).render(<App />));
