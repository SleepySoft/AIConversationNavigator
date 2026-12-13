import MarkdownIt from "markdown-it";
import texmath from "markdown-it-texmath";
import katex from "katex";
import mermaid from "mermaid";
import { normalizeSvgImageUrl, svgImageUrl } from "./svg-image.js";

const markdown = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: true
}).use(texmath, {
  engine: katex,
  delimiters: ["dollars", "brackets", "beg_end"],
  katexOptions: { throwOnError: false, trust: false, maxExpand: 1000 }
});

// markdown-it rejects SVG data URLs by default. Only admit them as images,
// after parsing and sanitizing their contents; ordinary links keep its policy.
const validateLink = markdown.validateLink.bind(markdown);
markdown.validateLink = (url) => /^data:image\/svg\+xml[;,]/i.test(url) || validateLink(url);
const originalImage = markdown.renderer.rules.image;
markdown.renderer.rules.image = (tokens, index, options, environment, renderer) => {
  const token = tokens[index];
  const source = token.attrGet("src") || "";
  if (/^data:image\/svg\+xml[;,]/i.test(source)) {
    const safe = normalizeSvgImageUrl(source);
    if (!safe) return markdown.utils.escapeHtml(token.content || "[Invalid SVG]");
    token.attrSet("src", safe);
  }
  return originalImage(tokens, index, options, environment, renderer);
};

const originalFence = markdown.renderer.rules.fence;
markdown.renderer.rules.fence = (tokens, index, options, environment, renderer) => {
  const token = tokens[index];
  if (token.info.trim().split(/\s+/)[0].toLowerCase() === "mermaid") {
    return `<div class="acn-mermaid"><pre><code>${markdown.utils.escapeHtml(token.content)}</code></pre></div>\n`;
  }
  return originalFence(tokens, index, options, environment, renderer);
};

mermaid.initialize({
  startOnLoad: false,
  securityLevel: "strict",
  suppressErrorRendering: true,
  theme: "default",
  htmlLabels: false,
  flowchart: { htmlLabels: false }
});

let diagramId = 0;
async function renderDiagrams(root) {
  for (const block of root.querySelectorAll(".acn-mermaid")) {
    if (block.dataset.rendered) continue;
    block.dataset.rendered = "pending";
    const source = block.querySelector("code")?.textContent || "";
    const container = document.createElement("div");
    container.style.cssText = "position:absolute;left:-100000px;top:0;visibility:hidden";
    document.body.append(container);
    try {
      const { svg } = await mermaid.render(`acn-mermaid-${Date.now()}-${++diagramId}`, source, container);
      const url = svgImageUrl(svg);
      if (!url) throw new Error("Invalid diagram SVG");
      const image = document.createElement("img");
      image.src = url;
      image.alt = "Mermaid diagram";
      block.replaceChildren(image);
      block.dataset.rendered = "true";
    } catch {
      block.dataset.rendered = "error";
      const notice = document.createElement("p");
      notice.textContent = "Mermaid 图表无法渲染，已保留源码。";
      block.append(notice);
    } finally {
      container.remove();
    }
  }
}

// texmath handles standalone \[...\] blocks; Copilot also places them inside
// paragraphs, where markdown-it would otherwise treat the slashes as escapes.
markdown.inline.ruler.before("escape", "acn_inline_display_math", (state, silent) => {
  if (state.src.slice(state.pos, state.pos + 2) !== "\\[") {
    return false;
  }
  const end = state.src.indexOf("\\]", state.pos + 2);
  if (end < 0) {
    return false;
  }
  if (!silent) {
    const token = state.push("acn_inline_display_math", "", 0);
    token.content = state.src.slice(state.pos + 2, end).trim();
  }
  state.pos = end + 2;
  return true;
});
markdown.renderer.rules.acn_inline_display_math = (tokens, index) =>
  katex.renderToString(tokens[index].content, {
    displayMode: true,
    throwOnError: false,
    trust: false,
    maxExpand: 1000
  });

const originalLinkOpen = markdown.renderer.rules.link_open ||
  ((tokens, index, options, environment, renderer) =>
    renderer.renderToken(tokens, index, options));
markdown.renderer.rules.link_open = (tokens, index, options, environment, renderer) => {
  if (/^data:/i.test(tokens[index].attrGet("href") || "")) {
    tokens[index].attrSet("href", "#");
  }
  tokens[index].attrSet("target", "_blank");
  tokens[index].attrSet("rel", "noopener noreferrer");
  return originalLinkOpen(tokens, index, options, environment, renderer);
};

function renderMarkdown(source) {
  const content = String(source || "");
  try {
    return markdown.render(content);
  } catch (error) {
    console.warn("[AI Conversation Navigator] Markdown rendering failed", error);
    return `<p>${markdown.utils.escapeHtml(content)}</p>`;
  }
}

window.__ACN_PREVIEW_RENDERER__ = { renderMarkdown, renderDiagrams };
