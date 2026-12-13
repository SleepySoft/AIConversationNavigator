import DOMPurify from "dompurify";

// Keep diagrams in an image document: their styles and IDs cannot affect the
// conversation page, and SVG scripts/handlers are never inserted into its DOM.
export function svgImageUrl(source) {
  const clean = DOMPurify.sanitize(source, {
    USE_PROFILES: { svg: true, svgFilters: true },
    FORBID_TAGS: ["foreignObject"]
  });
  const doc = new DOMParser().parseFromString(clean, "image/svg+xml");
  const svg = doc.documentElement;
  if (svg.localName !== "svg" || doc.querySelector("parsererror")) return null;
  svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  // Markdown destinations treat literal parentheses as delimiters.
  return "data:image/svg+xml;charset=utf-8," +
    encodeURIComponent(new XMLSerializer().serializeToString(svg))
      .replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16)}`);
}

export function normalizeSvgImageUrl(url) {
  const match = /^data:image\/svg\+xml((?:;[^,]*)?),(.*)$/is.exec(url);
  if (!match) return null;
  try {
    const source = /;base64(?:;|$)/i.test(match[1])
      ? new TextDecoder().decode(Uint8Array.from(atob(match[2]), (c) => c.charCodeAt(0)))
      : decodeURIComponent(match[2]);
    return svgImageUrl(source);
  } catch {
    return null;
  }
}
