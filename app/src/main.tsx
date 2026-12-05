import "./polyfills.ts";
import "./styles.css";
import { createRoot } from "react-dom/client";

// Load the app after the Buffer polyfill is installed (Solana libraries need it at import time).
import("./App.tsx").then(({ default: App }) => createRoot(document.getElementById("root")!).render(<App />));
