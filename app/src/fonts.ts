// Self-hosted OFL fonts (Bricolage Grotesque for display, JetBrains Mono for numbers), registered with
// font-display: optional so text never jumps when a font arrives late (no layout shift); cached on later visits.
import b600 from "@fontsource/bricolage-grotesque/files/bricolage-grotesque-latin-600-normal.woff2?url";
import b800 from "@fontsource/bricolage-grotesque/files/bricolage-grotesque-latin-800-normal.woff2?url";
import m400 from "@fontsource/jetbrains-mono/files/jetbrains-mono-latin-400-normal.woff2?url";
import m600 from "@fontsource/jetbrains-mono/files/jetbrains-mono-latin-600-normal.woff2?url";

const faces: [string, string, string][] = [["Bricolage Grotesque", b600, "600"], ["Bricolage Grotesque", b800, "800"], ["JetBrains Mono", m400, "400"], ["JetBrains Mono", m600, "600"]];
export function loadFonts(): Promise<unknown> {
  if (!("fonts" in document) || typeof FontFace === "undefined") return Promise.resolve();
  return Promise.all(faces.map(([family, url, weight]) => {
    const f = new FontFace(family, `url(${url}) format("woff2")`, { weight, style: "normal", display: "optional" });
    document.fonts.add(f);
    return f.load().catch(() => null);
  }));
}
