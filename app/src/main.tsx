import "./styles.css";
import { createRoot } from "react-dom/client";
import { loadFonts } from "./fonts.ts";

// The live demo has ended: the app shows this notice and makes no calls to the gateway. The full app is in App.tsx
// (see git history of this file for the previous entry point).
void loadFonts();
createRoot(document.getElementById("root")!).render(
  <main className="wrap" style={{ minHeight: "100vh", display: "flex", flexDirection: "column", justifyContent: "center", gap: 16, maxWidth: 640 }}>
    <a className="wordmark" href="/">Trest<i>.</i></a>
    <h1>The live demo has ended.</h1>
    <p>Trest ran on a fork of Solana mainnet with test funds. You can still watch the demo or read the docs.</p>
    <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
      <a className="btn btn-primary" href="https://youtu.be/v8G6XOGYBdc">Watch the video</a>
      <a className="btn btn-secondary" href="/docs/">Read the docs</a>
    </div>
  </main>,
);
