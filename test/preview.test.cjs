const assert = require("node:assert/strict");
const { existsSync, readFileSync } = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { JSDOM } = require("jsdom");
const { IDBFactory } = require("fake-indexeddb");

function createRenderer() {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "https://m365.cloud.microsoft/chat",
    runScripts: "outside-only"
  });
  const bundle = readFileSync(path.join(__dirname, "../dist/preview-renderer.js"), "utf8");
  dom.window.TextDecoder = TextDecoder;
  dom.window.eval(bundle);
  const adapter = readFileSync(path.join(__dirname, "../dist/providers/copilot-markdown.js"), "utf8");
  dom.window.eval(adapter);
  return {
    dom,
    renderer: dom.window.__ACN_PREVIEW_RENDERER__,
    copilot: dom.window.__ACN_CONTENT_ADAPTERS__.copilot
  };
}

async function waitFor(condition, message, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (!await condition()) {
    if (Date.now() >= deadline) {
      assert.fail(message);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("bundles local KaTeX fonts for the extension", () => {
  const manifest = require("../manifest.json");
  const css = readFileSync(path.join(__dirname, "../dist/katex.css"), "utf8");
  assert.ok(manifest.content_scripts[0].css.includes("dist/katex.css"));
  assert.ok(manifest.web_accessible_resources[0].resources.includes("dist/fonts/*"));
  assert.doesNotMatch(css, /\.woff(?!2)|\.ttf/);
  const fontNames = Array.from(css.matchAll(/dist\/fonts\/([^)]*?)\.(?:woff2|woff|ttf)/g),
    (match) => match[0].slice("dist/".length));
  assert.ok(fontNames.length > 0);
  for (const font of fontNames) {
    assert.ok(existsSync(path.join(__dirname, "../dist", font)));
  }
});

test("renders Markdown structure and both Copilot math delimiter styles", () => {
  const { dom, renderer } = createRenderer();
  const html = renderer.renderMarkdown([
    "# Result",
    "",
    "- first item",
    "- second item with $x^2$ and \\(y^2\\)",
    "",
    "\\[\\frac{a}{b}\\]",
    "",
    "$$\\sqrt{2}$$",
    "",
    "| A | B |",
    "|---|---|",
    "| 1 | 2 |"
  ].join("\n"));
  const root = dom.window.document.createElement("div");
  root.innerHTML = html;
  assert.equal(root.querySelector("h1")?.textContent, "Result");
  assert.equal(root.querySelectorAll("li").length, 2);
  assert.equal(root.querySelectorAll("table td").length, 2);
  assert.ok(root.querySelectorAll(".katex").length >= 4, html);
  assert.ok(root.querySelectorAll(".katex-display").length >= 2, html);
  dom.window.close();
});

test("keeps code literal and escapes raw HTML", () => {
  const { dom, renderer } = createRenderer();
  const html = renderer.renderMarkdown([
    "`$x$` and `\\[x\\]`",
    "",
    "```text",
    "$$not math$$ and \\[y\\]",
    "```",
    "",
    "<script>alert(1)</script>",
    "",
    "[unsafe](javascript:alert(1))",
    "",
    "$\\href{javascript:alert(1)}{unsafe}$"
  ].join("\n"));
  const root = dom.window.document.createElement("div");
  root.innerHTML = html;
  assert.equal(root.querySelectorAll(".katex").length, 1);
  assert.match(root.textContent, /\$\$not math\$\$/);
  assert.equal(root.querySelector("script"), null);
  assert.equal(root.querySelector('a[href^="javascript:"]'), null);
  dom.window.close();
});

test("renders SVG data images, preserves marker references and removes active content", () => {
  const { dom, renderer } = createRenderer();
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 340 224" onload="alert(1)">' +
    '<script>alert(1)</script><defs><marker id="ar"><path d="M0 0L6 3L0 6"/></marker></defs>' +
    '<path d="M0 0L100 100" marker-end="url(#ar)"/><text>目标状态</text></svg>';
  for (const url of [
    `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg).replaceAll("(", "%28").replaceAll(")", "%29")}`,
    `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`
  ]) {
    const root = dom.window.document.createElement("div");
    root.innerHTML = renderer.renderMarkdown(`![diagram](${url})`);
    const image = root.querySelector("img");
    assert.ok(image, root.innerHTML);
    const decoded = decodeURIComponent(image.src.split(",")[1]);
    assert.match(decoded, /目标状态/);
    assert.match(decoded, /marker-end="url\(#ar\)"/);
    assert.doesNotMatch(decoded, /onload|<script/);
  }
  assert.doesNotMatch(renderer.renderMarkdown("![](data:image/svg+xml,%ZZ)"), /<img/);
  assert.doesNotMatch(renderer.renderMarkdown("[unsafe](data:image/svg+xml,%3Csvg%2F%3E)"), /href="data:/);
  dom.window.close();
});

test("renders Mermaid locally and preserves invalid diagram source", async () => {
  const { dom, renderer } = createRenderer();
  dom.window.SVGElement.prototype.getBBox = function () {
    return { x: 0, y: 0, width: (this.textContent || "").length * 8, height: 16 };
  };
  dom.window.SVGElement.prototype.getComputedTextLength = function () {
    return (this.textContent || "").length * 8;
  };
  const root = dom.window.document.createElement("div");
  root.innerHTML = renderer.renderMarkdown('```mermaid\nflowchart LR\nA[目标状态] --> B[实际结果]\n```\n\n```mermaid\ninvalid diagram\n```\n\n```js\nconst x = 1;\n```');
  dom.window.document.body.append(root);
  await renderer.renderDiagrams(root);
  const blocks = root.querySelectorAll(".acn-mermaid");
  assert.equal(blocks[0].dataset.rendered, "true", blocks[0].innerHTML);
  const svg = decodeURIComponent(blocks[0].querySelector("img").src.split(",")[1]);
  assert.match(svg, /目标状态/);
  assert.match(svg, /<style/);
  assert.doesNotMatch(svg, /foreignObject/);
  assert.equal(blocks[1].dataset.rendered, "error");
  assert.equal(blocks[1].querySelector("code").textContent.trim(), "invalid diagram");
  assert.match(root.querySelector("code.language-js").textContent, /const x/);
  await renderer.renderDiagrams(root);
  assert.equal(blocks[1].querySelectorAll("p").length, 1);
  assert.equal(dom.window.document.querySelector('[id^="acn-mermaid-"]'), null);
  dom.window.close();
});

test("recovers rendered Copilot structure and MathML TeX annotation", () => {
  const { dom, renderer, copilot } = createRenderer();
  const reply = dom.window.document.createElement("div");
  reply.innerHTML = `<h2>Answer</h2><p>Text <strong>bold</strong> and
    <math alttext="x^2"><semantics><mi>x</mi><annotation encoding="application/x-tex">x^2</annotation></semantics></math>.</p>
    <pre><code>const x = 2;</code></pre>`;
  const recovered = copilot.extractAssistantContent(reply).content;
  assert.match(recovered, /^## Answer/);
  assert.match(recovered, /\*\*bold\*\*/);
  assert.match(recovered, /\$x\^2\$/);
  assert.match(recovered, /```/);
  assert.ok(renderer.renderMarkdown(recovered).includes('class="katex"'));
  dom.window.close();
});

test("converts MathML without a TeX annotation", () => {
  const { dom, renderer, copilot } = createRenderer();
  const reply = dom.window.document.createElement("div");
  reply.innerHTML = `<p>Ratio: <math><mfrac><mi>a</mi><mi>b</mi></mfrac></math></p>`;
  const recovered = copilot.extractAssistantContent(reply).content;
  assert.match(recovered, /\\frac\{a\}\{b\}/);
  assert.ok(renderer.renderMarkdown(recovered).includes('class="katex"'));
  dom.window.close();
});

test("keeps block MathML as a display equation", () => {
  const { dom, renderer, copilot } = createRenderer();
  const reply = dom.window.document.createElement("div");
  reply.innerHTML = `<p>Before</p><math display="block"><mfrac><mi>a</mi><mi>b</mi></mfrac></math><p>After</p>`;
  const recovered = copilot.extractAssistantContent(reply).content;
  assert.match(recovered, /\$\$\n\\frac/);
  const root = dom.window.document.createElement("div");
  root.innerHTML = renderer.renderMarkdown(recovered);
  assert.ok(root.querySelector(".katex-display"));
  dom.window.close();
});

test("extracts one equation from a KaTeX wrapper with duplicate visual text", () => {
  const { dom, copilot } = createRenderer();
  const reply = dom.window.document.createElement("div");
  reply.innerHTML = `<span class="katex-display"><span class="katex">
    <span class="katex-mathml"><math><semantics><mrow><mi>S</mi><mo>=</mo><mi>r</mi></mrow>
      <annotation encoding="application/x-tex">S=rD+P</annotation>
    </semantics></math></span>
    <span class="katex-html" aria-hidden="true">𝐒 = 𝐫 𝐃 + 𝐏</span>
  </span></span>`;
  const markdown = copilot.extractAssistantContent(reply).content;
  assert.match(markdown, /^\$\$\nS=rD\+P\n\$\$$/);
  assert.equal((markdown.match(/S=rD\+P/g) || []).length, 1);
  dom.window.close();
});

test("preserves literal Copilot math delimiters in rich text", () => {
  const { dom, renderer, copilot } = createRenderer();
  const reply = dom.window.document.createElement("div");
  reply.innerHTML = `<p>Inline \\(x^2\\) and block \\[a+b\\].</p>`;
  const recovered = copilot.extractAssistantContent(reply).content;
  const html = renderer.renderMarkdown(recovered);
  const root = dom.window.document.createElement("div");
  root.innerHTML = html;
  assert.equal(root.querySelectorAll(".katex").length, 2, recovered);
  dom.window.close();
});

test("marks plain Copilot DOM as text and recognizes a mislabeled cache", () => {
  const { dom, copilot } = createRenderer();
  const reply = dom.window.document.createElement("div");
  reply.textContent = "Plain Text\nA → B\n\n主体\t资产\n银行\t贷款";
  const extracted = copilot.extractAssistantContent(reply);
  assert.equal(extracted.format, "text");
  assert.ok(copilot.looksLikeTextCache(extracted.content));
  assert.equal(copilot.looksLikeTextCache("```text\nPlain Text\nA → B\n```"), false);
  dom.window.close();
});

test("formats lossy Copilot text caches without changing their stored text", () => {
  const { dom, renderer, copilot } = createRenderer();
  const legacy = [
    "一、先给结论",
    "",
    "主体\t资产\t负债",
    "银行\t贷款 100\t存款 100",
    "企业\t存款 100\t贷款 100",
    "",
    "Plain Text",
    "A → B → C",
    "",
    "实际利率",
    "≈",
    "名义利率",
    "−",
    "通胀率",
    "=",
    "−",
    "3",
    "%",
    "实际利率≈名义利率−通胀率=−3%"
  ].join("\n");
  const prepared = copilot.prepareLegacyPreview(legacy);
  const root = dom.window.document.createElement("div");
  root.innerHTML = renderer.renderMarkdown(prepared);
  assert.equal(root.querySelector("h3")?.textContent, "一、先给结论");
  assert.equal(root.querySelectorAll("table tr").length, 3);
  assert.equal(root.querySelector("pre")?.textContent.trim(), "A → B → C");
  assert.ok(root.querySelector(".katex-display"));
  assert.ok(legacy.includes("Plain Text"));
  assert.ok(!legacy.includes("```"));
  dom.window.close();
});

test("the new Copilot home loads the Navigator with the Copilot provider", async () => {
  const url = "https://copilot.cloud.microsoft/home?auth=2&redirfrom=mcmToCcm";
  const matchPattern = `${new URL(url).origin}/*`;
  const manifest = require("../manifest.json");
  assert.ok(manifest.host_permissions.includes(matchPattern));
  assert.ok(manifest.web_accessible_resources.some(({ matches, resources }) =>
    matches.includes(matchPattern) && resources.includes("dist/fonts/*")));
  const entry = manifest.content_scripts.find(({ matches }) => matches.includes(matchPattern));
  assert.ok(entry, "the Copilot content scripts match the new domain");
  assert.ok(entry.css.includes("dist/katex.css"));

  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    url,
    runScripts: "outside-only"
  });
  try {
    dom.window.indexedDB = new IDBFactory();
    for (const script of entry.js) {
      dom.window.eval(readFileSync(path.join(__dirname, "..", script), "utf8"));
    }

    await waitFor(() => dom.window.__AI_CONVERSATION_NAVIGATOR__?.state.currentSession,
      "the Navigator selects a provider on the new Copilot home");
    assert.equal(dom.window.__AI_CONVERSATION_NAVIGATOR__.state.currentSession.platform, "copilot");
    assert.ok(dom.window.document.getElementById("ai-conversation-navigator"));
    assert.ok(dom.window.__ACN_CONTENT_ADAPTERS__?.copilot);
  } finally {
    dom.window.close();
  }
});

test("cached preview displays rendered Markdown and equations", async () => {
  const dom = new JSDOM(`<!doctype html><html><body>
    <div data-testid="m365-chat-llm-web-ui-chat-message" data-message-index="0">
      <div data-testid="chatInput">Explain $x^2$</div>
      <div data-testid="markdown-reply">
        <h2>Answer</h2>
        <p>Formula: <math alttext="x^2"><semantics><mi>x</mi>
          <annotation encoding="application/x-tex">x^2</annotation>
        </semantics></math></p>
      </div>
    </div>
  </body></html>`, {
    url: "https://m365.cloud.microsoft/chat/conversation/example",
    runScripts: "outside-only"
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, "innerText", {
    get() { return this.textContent; }
  });
  dom.window.indexedDB = new IDBFactory();
  dom.window.eval(readFileSync(path.join(__dirname, "../dist/preview-renderer.js"), "utf8"));
  dom.window.eval(readFileSync(path.join(__dirname, "../dist/providers/copilot-markdown.js"), "utf8"));
  dom.window.eval(readFileSync(path.join(__dirname, "../src/navigator.user.js"), "utf8"));
  await waitFor(() => dom.window.document.querySelector('[data-action="preview"]'),
    "preview button exists");
  const button = dom.window.document.querySelector('[data-action="preview"]');
  assert.equal(button.disabled, false);
  button.click();
  const preview = dom.window.document.querySelector(".acn-preview");
  assert.equal(preview.hidden, false);
  assert.equal(preview.querySelectorAll(".acn-preview-content h2").length, 1);
  assert.ok(preview.querySelector(".acn-preview-content .katex"));
  const cached = dom.window.__AI_CONVERSATION_NAVIGATOR__.state.currentSession
    .messageMap.get("0|assistant");
  cached.content = "Plain Text\n".repeat(100);
  cached.format = "text";
  dom.window.__AI_CONVERSATION_NAVIGATOR__.collect();
  assert.equal(cached.format, "markdown");
  assert.match(cached.content, /## Answer/);
  cached.content = "Plain Text\n".repeat(100);
  cached.format = "markdown";
  dom.window.__AI_CONVERSATION_NAVIGATOR__.collect();
  assert.match(cached.content, /## Answer/);
  dom.window.close();
});

test("records an image-only user turn together with its assistant reply", async () => {
  const dom = new JSDOM(`<!doctype html><html><head>
    <title>const titleFromPreviousConversation = true;</title>
  </head><body>
    <div data-testid="m365-chat-llm-web-ui-chat-message" data-message-index="0">
      <div data-testid="chatQuestion">
        <div role="article">
          <div role="button" aria-label="image.png">
            <img alt="image.png" src="data:image/png;base64,AA==">
          </div>
          <div data-testid="chatOutput"><br aria-hidden="true"></div>
        </div>
      </div>
      <div data-testid="markdown-reply"><p>I can see the image.</p></div>
    </div>
  </body></html>`, {
    url: "https://m365.cloud.microsoft/chat/conversation/image-only",
    runScripts: "outside-only"
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, "innerText", {
    get() { return this.textContent; }
  });
  dom.window.indexedDB = new IDBFactory();
  dom.window.eval(readFileSync(path.join(__dirname, "../dist/preview-renderer.js"), "utf8"));
  dom.window.eval(readFileSync(path.join(__dirname, "../dist/providers/copilot-markdown.js"), "utf8"));
  dom.window.eval(readFileSync(path.join(__dirname, "../src/navigator.user.js"), "utf8"));
  await waitFor(() => dom.window.__AI_CONVERSATION_NAVIGATOR__.state.currentSession,
    "image conversation session becomes ready");

  const navigator = dom.window.__AI_CONVERSATION_NAVIGATOR__;
  const session = navigator.state.currentSession;
  assert.equal(session.messageMap.get("0|user")?.content, "[Image: image.png]");
  assert.equal(session.messageMap.get("0|assistant")?.content, "I can see the image.");
  assert.equal(session.coverage.progress, 100);
  assert.equal(session.title, "Image: image.png");
  assert.equal(dom.window.document.querySelector(".acn-section .acn-title")?.textContent,
    "Image: image.png");
  assert.equal(dom.window.document.querySelector(".acn-outline-title")?.textContent,
    "[Image: image.png]");
  assert.equal(dom.window.document.querySelector('[data-action="preview"]')?.disabled, false);
  dom.window.close();
});

test("exports legacy Copilot replies as prepared Markdown text", async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "https://m365.cloud.microsoft/chat/conversation/legacy",
    runScripts: "outside-only"
  });
  dom.window.indexedDB = new IDBFactory();
  dom.window.eval(readFileSync(path.join(__dirname, "../dist/preview-renderer.js"), "utf8"));
  dom.window.eval(readFileSync(path.join(__dirname, "../dist/providers/copilot-markdown.js"), "utf8"));
  dom.window.eval(readFileSync(path.join(__dirname, "../src/navigator.user.js"), "utf8"));
  await waitFor(() => dom.window.__AI_CONVERSATION_NAVIGATOR__.state.currentSession,
    "legacy conversation session becomes ready");

  const session = dom.window.__AI_CONVERSATION_NAVIGATOR__.state.currentSession;
  const legacy = "主体\t资产\n银行\t贷款\n\nPlain Text\nA → B";
  session.messages = [
    { index: 0, role: "user", content: "Question", format: "text", key: "0|user" },
    { index: 0, role: "assistant", content: legacy, format: "markdown", key: "0|assistant" }
  ];
  let exportedBlob;
  dom.window.URL.createObjectURL = (blob) => {
    exportedBlob = blob;
    return "blob:preview-test";
  };
  dom.window.URL.revokeObjectURL = () => {};
  dom.window.HTMLAnchorElement.prototype.click = () => {};
  dom.window.__AI_CONVERSATION_NAVIGATOR__.exportMarkdown();
  const reader = new dom.window.FileReader();
  const exported = await new Promise((resolve, reject) => {
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsText(exportedBlob);
  });
  assert.match(exported, /\| 主体 \| 资产 \|/);
  assert.match(exported, /```text\nA → B\n```/);
  assert.equal(session.messages[1].content, legacy);
  dom.window.close();
});


function createChatGPTAdapter() {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "https://chatgpt.com/c/example",
    runScripts: "outside-only"
  });
  const bundle = readFileSync(path.join(__dirname, "../dist/providers/chatgpt-markdown.js"), "utf8");
  dom.window.eval(bundle);
  return {
    dom,
    chatgpt: dom.window.__ACN_CONTENT_ADAPTERS__.chatgpt
  };
}

test("captures ChatGPT SVG diagrams, SVG images and Mermaid source as portable Markdown", () => {
  const { dom, chatgpt } = createChatGPTAdapter();
  const response = dom.window.document.createElement("div");
  response.innerHTML = `<div data-markdown-text-style="assistant-message">
    <svg data-d-component="svg" viewBox="0 0 340 224"><text>控制机制</text><path marker-end="url(#ar)"/></svg>
    <svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="2"/></svg>
    <img alt="existing" src="data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%3E%3Cpath%20marker-end%3D%22url(%23ar)%22%2F%3E%3C%2Fsvg%3E">
    <pre><code class="language-mermaid">graph LR\nA--&gt;B</code></pre>
    <button>Copy</button></div>`;
  const extracted = chatgpt.extractAssistantContent(response);
  assert.equal(extracted.format, "markdown");
  assert.equal((extracted.content.match(/!\[/g) || []).length, 3);
  assert.match(extracted.content, /```mermaid\ngraph LR\nA-->B\n```/);
  assert.doesNotMatch(extracted.content, /url\(/);
  assert.ok(response.querySelector("svg"), "extraction leaves the page unchanged");
  dom.window.eval(readFileSync(path.join(__dirname, "../dist/preview-renderer.js"), "utf8"));
  const root = dom.window.document.createElement("div");
  root.innerHTML = dom.window.__ACN_PREVIEW_RENDERER__.renderMarkdown(extracted.content);
  assert.equal(root.querySelectorAll("img").length, 3, extracted.content);
  assert.match(decodeURIComponent(root.querySelector("img").src), /控制机制/);
  dom.window.close();
});

test("converts ChatGPT DIL response content and strips action chrome", () => {
  const { dom, chatgpt } = createChatGPTAdapter();
  const response = dom.window.document.createElement("div");
  response.innerHTML = `<div data-response-body="msg-1">
    <div data-markdown-text-style="assistant-message">
      <p data-d-component="text">PS5 可以输出声音。<span><strong>没有 3.5mm 接口。</strong></span></p>
      <h2 data-d-component="title"><strong>一、方案</strong></h2>
      <div data-d-component="table"><div data-d-table-viewport="true"><table><tbody>
        <tr><th data-d-component="table-cell"><p data-d-component="text">方案</p></th><th data-d-component="table-cell"><p data-d-component="text">设备</p></th></tr>
        <tr><td data-d-component="table-cell"><p data-d-component="text"><code>A</code></p></td><td data-d-component="table-cell"><p data-d-component="text">B</p></td></tr>
      </tbody></table></div></div>
      <button type="button">Copy</button>
    </div>
  </div>`;
  const extracted = chatgpt.extractAssistantContent(response);
  assert.equal(extracted.format, "markdown");
  assert.match(extracted.content, /\*\*没有 3\.5mm 接口。\*\*/);
  assert.match(extracted.content, /## \*\*一、方案\*\*/);
  assert.match(extracted.content, /\| 方案 \| 设备 \|/);
  assert.match(extracted.content, /\| `A` \| B \|/);
  assert.doesNotMatch(extracted.content, /Copy/);
  const tableLines = extracted.content.split("\n").filter((line) => line.includes("|"));
  assert.ok(tableLines.every((line) => /^\s*\|.*\|\s*$/.test(line)),
    `table rows must be single lines: ${extracted.content}`);
  assert.equal(chatgpt.looksLikeTextCache(extracted.content), false);
  assert.equal(chatgpt.looksLikeTextCache("| \n日志内容\n\n | \n\n结果\n\n |\n| --- | --- |"), true);
  assert.equal(chatgpt.looksLikeTextCache("| A | B |\n| --- | --- |\n| 1 | 2 |\n\nafter"), false);
  assert.equal(chatgpt.looksLikeTextCache("```\n| not a table\nvalue\n```"), false);
  dom.window.close();
});

test("collects a ChatGPT conversation with turn indexes and exports chatgpt platform", async () => {
  const dom = new JSDOM(`<!doctype html><html><head><title>测试对话</title></head><body>
    <div class="thread-scroll-container">
      <div data-talvt-turn-state="complete">
        <div data-chatgpt-search-unit-key="fallback-turn-0:0:user" data-chatgpt-search-message-ids="u-1">
          <div data-user-message-bubble="true"><div>问题一</div></div>
          <div aria-label="复制消息"></div>
        </div>
        <div data-chatgpt-search-unit-key="fallback-turn-0:2:assistant" data-chatgpt-search-message-ids="a-1">
          <h4 data-conversation-role="assistant">ChatGPT 说：</h4>
          <div data-response-body="a-1">
            <div data-markdown-text-style="assistant-message">
              <p data-d-component="text">答案一</p>
            </div>
          </div>
        </div>
      </div>
      <div data-talvt-turn-state="complete">
        <div data-chatgpt-search-unit-key="fallback-turn-1:0:user" data-chatgpt-search-message-ids="u-2">
          <div data-user-message-bubble="true"><div>问题二</div></div>
        </div>
        <div data-chatgpt-search-unit-key="fallback-turn-1:2:assistant" data-chatgpt-search-message-ids="a-2">
          <h4 data-conversation-role="assistant">ChatGPT 说：</h4>
          <div data-response-body="a-2">
            <div data-markdown-text-style="assistant-message">
              <p data-d-component="text">答案二</p>
            </div>
          </div>
        </div>
      </div>
    </div>
  </body></html>`, {
    url: "https://chatgpt.com/c/6af7af36-example",
    runScripts: "outside-only"
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, "innerText", {
    get() { return this.textContent; }
  });
  dom.window.indexedDB = new IDBFactory();
  dom.window.eval(readFileSync(path.join(__dirname, "../dist/preview-renderer.js"), "utf8"));
  dom.window.eval(readFileSync(path.join(__dirname, "../dist/providers/chatgpt-markdown.js"), "utf8"));
  dom.window.eval(readFileSync(path.join(__dirname, "../src/navigator.user.js"), "utf8"));
  await waitFor(() => dom.window.__AI_CONVERSATION_NAVIGATOR__.state.currentSession,
    "chatgpt session becomes ready");

  const navigator = dom.window.__AI_CONVERSATION_NAVIGATOR__;
  const session = navigator.state.currentSession;
  assert.equal(session.platform, "chatgpt");
  assert.equal(session.title, "测试对话");
  assert.equal(session.messageMap.get("0|user")?.content, "问题一");
  assert.equal(session.messageMap.get("0|assistant")?.content, "答案一");
  assert.equal(session.messageMap.get("1|user")?.content, "问题二");
  assert.equal(session.messageMap.get("1|assistant")?.content, "答案二");
  assert.equal(session.coverage.progress, 100);
  assert.equal(dom.window.document.querySelectorAll(".acn-outline-item").length, 2);

  let exportedBlob;
  dom.window.URL.createObjectURL = (blob) => {
    exportedBlob = blob;
    return "blob:chatgpt-test";
  };
  dom.window.URL.revokeObjectURL = () => {};
  dom.window.HTMLAnchorElement.prototype.click = () => {};
  navigator.exportMarkdown();
  const reader = new dom.window.FileReader();
  const exported = await new Promise((resolve, reject) => {
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsText(exportedBlob);
  });
  assert.match(exported, /platform: chatgpt/);
  assert.match(exported, /## 001 User\n\n问题一/);
  assert.match(exported, /## 002 Assistant\n\n答案二/);
  dom.window.close();
});


test("records a ChatGPT image-only user turn via its attachment block", async () => {
  const dom = new JSDOM(`<!doctype html><html><head><title>附件对话</title></head><body>
    <div data-talvt-turn-state="complete">
      <div data-chatgpt-search-unit-key="fallback-turn-0:0:user" data-chatgpt-search-message-ids="u-img">
        <div class="group/user-message flex flex-col items-end gap-2">
          <div>
            <button type="button" aria-label="用户附件">
              <img alt="用户附件" src="blob:fake">
            </button>
          </div>
          <div aria-label="复制消息"></div>
        </div>
      </div>
      <div data-chatgpt-search-unit-key="fallback-turn-0:2:assistant" data-chatgpt-search-message-ids="a-img">
        <div data-response-body="a-img">
          <div data-markdown-text-style="assistant-message">
            <p data-d-component="text">看到了截图。</p>
          </div>
        </div>
      </div>
    </div>
  </body></html>`, {
    url: "https://chatgpt.com/c/image-only",
    runScripts: "outside-only"
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, "innerText", {
    get() { return this.textContent; }
  });
  dom.window.indexedDB = new IDBFactory();
  dom.window.eval(readFileSync(path.join(__dirname, "../dist/preview-renderer.js"), "utf8"));
  dom.window.eval(readFileSync(path.join(__dirname, "../dist/providers/chatgpt-markdown.js"), "utf8"));
  dom.window.eval(readFileSync(path.join(__dirname, "../src/navigator.user.js"), "utf8"));
  await waitFor(() => dom.window.__AI_CONVERSATION_NAVIGATOR__.state.currentSession,
    "image conversation session becomes ready");

  const session = dom.window.__AI_CONVERSATION_NAVIGATOR__.state.currentSession;
  assert.equal(session.messageMap.get("0|user")?.content, "[Image: 用户附件]");
  assert.equal(session.messageMap.get("0|assistant")?.content, "看到了截图。");
  assert.equal(session.coverage.progress, 100);
  dom.window.close();
});

function chatGPTTurn(turn, userId, prompt, reply = "Answer", responseId = "answer") {
  return `<div data-talvt-turn-state="complete">
    <div data-chatgpt-search-unit-key="fallback-turn-${turn}:0:user" data-chatgpt-search-message-ids="${userId}">
      <div data-user-message-bubble="true">${prompt}</div>
    </div>
    <div data-chatgpt-search-unit-key="fallback-turn-${turn}:2:assistant" data-chatgpt-search-message-ids="${responseId}">
      <div data-response-body="${responseId}">${reply}</div>
    </div>
  </div>`;
}

async function sessionRecord(factory, record, id = "refresh-test") {
  return new Promise((resolve, reject) => {
    const request = factory.open("ai-conversation-navigator", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("sessions", { keyPath: "id" });
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const transaction = db.transaction("sessions", record ? "readwrite" : "readonly");
      const store = transaction.objectStore("sessions");
      const operation = record ? store.put(record) : store.get(id);
      transaction.oncomplete = () => { db.close(); resolve(operation.result); };
      transaction.onerror = () => { db.close(); reject(transaction.error); };
    };
  });
}

async function bootChatGPT(factory, markup) {
  const dom = new JSDOM(`<!doctype html><title>Refresh test</title><body><main>${markup}</main></body>`, {
    url: "https://chatgpt.com/c/refresh-test",
    runScripts: "outside-only"
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, "innerText", {
    get() { return this.textContent; }
  });
  dom.window.indexedDB = factory;
  dom.window.eval(readFileSync(path.join(__dirname, "../src/navigator.user.js"), "utf8"));
  await waitFor(() => dom.window.__AI_CONVERSATION_NAVIGATOR__.state.currentSession,
    "restored conversation is ready");
  return dom;
}

test("ChatGPT refresh keeps rebuilt legacy turns stable across temporary search-unit numbers", async () => {
  const factory = new IDBFactory();
  await sessionRecord(factory, {
    id: "refresh-test", platform: "chatgpt", title: "Refresh test",
    messages: [
      { index: 0, role: "user", content: "First question" },
      { index: 0, role: "assistant", content: "First answer" },
      { index: 1, role: "user", content: "Second question" },
      { index: 1, role: "assistant", content: "Second answer" }
    ]
  });
  for (let refresh = 0; refresh < 3; refresh++) {
    const dom = await bootChatGPT(factory,
      chatGPTTurn(20 + refresh * 2, "u-1", "First  question", "First answer", `a-${refresh}`) +
      chatGPTTurn(21 + refresh * 2, "u-2", "Second question", "Second answer", `b-${refresh}`));
    try {
      const navigator = dom.window.__AI_CONVERSATION_NAVIGATOR__;
      for (let i = 0; i < 3; i++) navigator.collect();
      assert.equal(navigator.state.currentSession.messages.length, 4);
      assert.deepEqual(Array.from(dom.window.document.querySelectorAll("[data-talvt-turn-state]"),
        (node) => node.dataset.acnIndex), ["0", "1"]);
      assert.equal(dom.window.document.querySelectorAll(".acn-outline-item").length, 2);
      assert.equal(navigator.state.currentSession.coverage.progress, 100);
      await waitFor(async () => (await sessionRecord(factory))?.stableNodeKeys?.length === 2,
        "message identities are persisted even when only identity metadata changes", 2500);
    } finally {
      dom.window.close();
    }
  }
});

test("ChatGPT retains repeated prompts and stable indexes across partial reloads and changed replies", async () => {
  const factory = new IDBFactory();
  let dom = await bootChatGPT(factory,
    chatGPTTurn(0, "u-1", "Same question") + chatGPTTurn(1, "u-2", "Same question"));
  try {
    assert.equal(dom.window.__AI_CONVERSATION_NAVIGATOR__.state.currentSession.messages.length, 4);
    await waitFor(async () => (await sessionRecord(factory))?.stableNodeKeys?.length === 2,
      "both distinct user identities are saved", 2500);
  } finally { dom.window.close(); }
  dom = await bootChatGPT(factory, chatGPTTurn(0, "u-2", "Same question", "A longer regenerated answer", "new-answer-id"));
  try {
    const navigator = dom.window.__AI_CONVERSATION_NAVIGATOR__;
    assert.equal(navigator.state.currentSession.messages.length, 4);
    assert.equal(dom.window.document.querySelector("[data-talvt-turn-state]").dataset.acnIndex, "1");
    assert.equal(navigator.state.currentSession.messageMap.get("1|assistant").content, "A longer regenerated answer");
    dom.window.document.querySelector("main").insertAdjacentHTML("beforeend", chatGPTTurn(0, "u-3", "Same question"));
    navigator.collect();
    assert.equal(navigator.state.currentSession.messages.length, 6);
    assert.equal(navigator.state.currentSession.messageMap.get("2|user").content, "Same question");
    navigator.collect();
    assert.equal(navigator.state.currentSession.messages.length, 6);
  } finally { dom.window.close(); }
});

test("ChatGPT SPA navigation isolates caches when the new DOM arrives before the route poll", async () => {
  const dom = await bootChatGPT(new IDBFactory(), chatGPTTurn(0, "a-user", "Conversation A"));
  try {
    const navigator = dom.window.__AI_CONVERSATION_NAVIGATOR__;
    const first = navigator.state.currentSession;
    dom.window.document.querySelector("main").innerHTML = chatGPTTurn(0, "b-user", "Conversation B");
    dom.window.history.pushState({}, "", "/c/conversation-b");
    navigator.collect();
    assert.equal(navigator.state.currentSession.id, "conversation-b");
    assert.equal(first.messages.length, 2, "new messages never enter the previous conversation");
    assert.equal(first.messageMap.get("0|user").content, "Conversation A");
    assert.equal(navigator.state.currentSession.messages.length, 2);
    assert.equal(navigator.state.currentSession.messageMap.get("0|user").content, "Conversation B");
    assert.equal(dom.window.document.querySelectorAll(".acn-outline-item").length, 1);
  } finally { dom.window.close(); }
});

test("ChatGPT SPA navigation ignores outgoing DOM, restores caches on back and saves both sessions", async () => {
  const factory = new IDBFactory();
  const dom = await bootChatGPT(factory, chatGPTTurn(0, "a-user", "Conversation A"));
  try {
    const navigator = dom.window.__AI_CONVERSATION_NAVIGATOR__;
    const first = navigator.state.currentSession;
    dom.window.history.pushState({}, "", "/c/conversation-b");
    navigator.collect();
    assert.equal(navigator.state.currentSession.id, "conversation-b");
    assert.equal(navigator.state.currentSession.messages.length, 0, "old DOM is not collected into B");
    assert.equal(dom.window.document.querySelectorAll(".acn-outline-item").length, 0);
    dom.window.document.querySelector("main").innerHTML = chatGPTTurn(0, "b-user", "Conversation B");
    navigator.collect();
    const second = navigator.state.currentSession;
    assert.equal(second.messages.length, 2);
    dom.window.history.replaceState({}, "", "/c/refresh-test");
    dom.window.dispatchEvent(new dom.window.PopStateEvent("popstate"));
    navigator.collect();
    assert.equal(navigator.state.currentSession, first);
    assert.equal(first.messages.length, 2, "outgoing B DOM never enters restored A");
    assert.equal(second.messages.length, 2);
    dom.window.document.querySelector("main").innerHTML = chatGPTTurn(9, "a-user", "Conversation A");
    navigator.collect();
    assert.equal(first.messages.length, 2);
    assert.equal(first.messageMap.get("0|user").content, "Conversation A");
    await waitFor(async () => (await sessionRecord(factory))?.messages?.length === 2,
      "the outgoing A session is saved during rapid navigation", 2500);
    await waitFor(async () => (await sessionRecord(factory, null, "conversation-b"))?.messages?.length === 2,
      "the outgoing B session is also saved", 2500);
  } finally { dom.window.close(); }
});

test("ChatGPT SPA navigation starts a fresh New chat and retains it when a conversation ID is assigned", async () => {
  const dom = await bootChatGPT(new IDBFactory(), chatGPTTurn(0, "a-user", "Conversation A"));
  try {
    const navigator = dom.window.__AI_CONVERSATION_NAVIGATOR__;
    const main = dom.window.document.querySelector("main");
    dom.window.history.pushState({}, "", "/");
    assert.equal(navigator.state.currentSession.id, "unknown");
    assert.equal(navigator.state.currentSession.messages.length, 0);
    main.innerHTML = chatGPTTurn(0, "new-user", "New question");
    navigator.collect();
    assert.equal(navigator.state.currentSession.messages.length, 2);
    dom.window.history.replaceState({}, "", "/c/new-conversation");
    assert.equal(navigator.state.currentSession.id, "new-conversation");
    assert.equal(navigator.state.currentSession.messages.length, 2);
    assert.equal(main.querySelector("[data-talvt-turn-state]").dataset.acnSession, "new-conversation");
    assert.equal(navigator.state.currentSession.messageMap.get("0|user").content, "New question");
    dom.window.history.pushState({}, "", "/");
    assert.equal(navigator.state.currentSession.messages.length, 0, "another New chat is empty again");
    assert.equal(dom.window.document.querySelectorAll(".acn-outline-item").length, 0);
    main.innerHTML = chatGPTTurn(0, "draft-user", "Unassigned draft");
    navigator.collect();
    dom.window.history.pushState({}, "", "/c/another-conversation");
    assert.equal(navigator.state.currentSession.messages.length, 0,
      "navigating to another conversation must not promote an unrelated draft");
  } finally { dom.window.close(); }
});

test("ChatGPT SPA navigation handles reused turn nodes and route changes observed during collection", async () => {
  const dom = await bootChatGPT(new IDBFactory(), chatGPTTurn(0, "a-user", "Conversation A"));
  try {
    const navigator = dom.window.__AI_CONVERSATION_NAVIGATOR__;
    const first = navigator.state.currentSession;
    const turn = dom.window.document.querySelector("[data-talvt-turn-state]");
    // Bypass our History wrapper to model another router replacing it.
    dom.reconfigure({ url: "https://chatgpt.com/c/conversation-b" });
    navigator.collect();
    assert.equal(navigator.state.currentSession.id, "conversation-b");
    assert.equal(navigator.state.currentSession.messages.length, 0);
    const template = dom.window.document.createElement("div");
    template.innerHTML = chatGPTTurn(0, "b-user", "Conversation B");
    turn.innerHTML = template.firstElementChild.innerHTML;
    navigator.collect();
    assert.equal(navigator.state.currentSession.messageMap.get("0|user").content, "Conversation B");
    assert.equal(first.messages.length, 2);
    assert.equal(turn.dataset.acnSession, "conversation-b");
  } finally { dom.window.close(); }
});

test("ChatGPT rebuilds previously contaminated disk caches and preserves an exportable backup", async () => {
  const factory = new IDBFactory();
  const messages = [];
  for (let index = 0; index < 5; index++) {
    messages.push({ index, role: "user", content: index === 4 ? "Current question" : `Foreign question ${index}` });
    messages.push({ index, role: "assistant", content: `Answer ${index}` });
  }
  await sessionRecord(factory, {
    id: "refresh-test", platform: "chatgpt", title: "Contaminated cache", messages,
    stableNodeKeys: [["user:current-user", 4]]
  });
  let dom = await bootChatGPT(factory, chatGPTTurn(4, "current-user", "Current question", "Current answer"));
  try {
    const navigator = dom.window.__AI_CONVERSATION_NAVIGATOR__;
    const session = navigator.state.currentSession;
    assert.equal(session.messages.length, 2, "foreign disk records are not restored into the outline");
    assert.equal(session.messageMap.get("0|user").content, "Current question");
    assert.equal(dom.window.document.querySelectorAll(".acn-outline-item").length, 1);
    assert.equal(session.recoveryBackup.messages.length, 10, "previous data is retained reversibly");
    let blob;
    dom.window.URL.createObjectURL = (value) => { blob = value; return "blob:cache-backup"; };
    dom.window.URL.revokeObjectURL = () => {};
    dom.window.HTMLAnchorElement.prototype.click = () => {};
    dom.window.document.querySelector('[data-action="export-cache-backup"]').click();
    const reader = new dom.window.FileReader();
    const exported = await new Promise((resolve) => {
      reader.onload = () => resolve(reader.result);
      reader.readAsText(blob);
    });
    assert.match(exported, /Foreign question 0/);
    navigator.exportMarkdown();
    const activeExport = await new Promise((resolve) => {
      reader.onload = () => resolve(reader.result);
      reader.readAsText(blob);
    });
    assert.match(activeExport, /Current question/);
    assert.doesNotMatch(activeExport, /Foreign question/);
    await waitFor(async () => (await sessionRecord(factory))?.recoveryBackup?.messages?.length === 10,
      "the clean cache and backup are saved together", 2500);
  } finally { dom.window.close(); }
  dom = await bootChatGPT(factory, "");
  try {
    const session = dom.window.__AI_CONVERSATION_NAVIGATOR__.state.currentSession;
    assert.equal(session.messages.length, 2, "verified unloaded cache remains available on a later reload");
    assert.equal(session.messageMap.get("0|user").content, "Current question");
    assert.equal(session.recoveryBackup.messages.length, 10);
    assert.equal(dom.window.document.querySelectorAll(".acn-outline-item").length, 1);
  } finally { dom.window.close(); }
});

test("ChatGPT streaming reply keeps one turn as an assistant placeholder acquires its user identity", async () => {
  const dom = await bootChatGPT(new IDBFactory(),
    chatGPTTurn(0, "old-user-1", "Earlier question 1") + chatGPTTurn(1, "old-user-2", "Earlier question 2"));
  try {
    const navigator = dom.window.__AI_CONVERSATION_NAVIGATOR__;
    const main = dom.window.document.querySelector("main");
    main.insertAdjacentHTML("beforeend", '<div data-talvt-turn-state="in-progress"></div>');
    navigator.collect();
    const turn = main.lastElementChild;
    turn.innerHTML = '<div data-chatgpt-search-unit-key="09d143f6-0327-489d-ba80-ea5d5bb6a171:2:assistant" data-chatgpt-search-message-ids="reply-id reply-id"><div data-response-body="reply-id">Partial answer</div></div>';
    navigator.collect();
    turn.insertAdjacentHTML("afterbegin", '<div data-chatgpt-search-unit-key="09d143f6-0327-489d-ba80-ea5d5bb6a171:0:user" data-chatgpt-search-message-ids="09d143f6-0327-489d-ba80-ea5d5bb6a171"><div data-user-message-bubble="true">New question</div></div>');
    navigator.collect();
    assert.equal(navigator.state.currentSession.messages.length, 6);
    assert.equal(navigator.state.currentSession.messageMap.get("2|user")?.content, "New question");
    assert.equal(turn.dataset.acnIndex, "2");
    assert.deepEqual(Array.from(dom.window.document.querySelectorAll(".acn-outline-no"), n => n.textContent),
      ["#001", "#002", "#003"]);
    assert.equal(navigator.state.currentSession.coverage.maxIndex, 2);
  } finally { dom.window.close(); }
});

test("ChatGPT ignores empty turn placeholders and temporary search-unit turn numbers", async () => {
  const dom = await bootChatGPT(new IDBFactory(),
    chatGPTTurn(0, "old-user-1", "Earlier question 1") + chatGPTTurn(1, "old-user-2", "Earlier question 2"));
  try {
    const navigator = dom.window.__AI_CONVERSATION_NAVIGATOR__;
    const main = dom.window.document.querySelector("main");
    main.insertAdjacentHTML("beforeend", '<div data-talvt-turn-state="in-progress"></div>');
    navigator.collect();
    const placeholder = main.lastElementChild;
    const template = dom.window.document.createElement("div");
    template.innerHTML = chatGPTTurn(99, "new-user", "New question");
    placeholder.innerHTML = template.firstElementChild.innerHTML;
    navigator.collect();
    assert.equal(placeholder.dataset.acnIndex, "2");
    assert.equal(navigator.state.currentSession.messages.length, 6);
  } finally { dom.window.close(); }
});

test("ChatGPT repairs a persisted assistant-only duplicate without discarding earlier turns", async () => {
  const factory = new IDBFactory();
  const userId = "09d143f6-0327-489d-ba80-ea5d5bb6a171";
  const messages = [
    { index: 0, role: "user", content: "Earlier question 1" },
    { index: 0, role: "assistant", content: "Earlier answer 1" },
    { index: 1, role: "user", content: "Earlier question 2" },
    { index: 1, role: "assistant", content: "Earlier answer 2" },
    { index: 2, role: "assistant", content: "Partial answer" },
    { index: 3, role: "user", content: "New question" },
    { index: 3, role: "assistant", content: "Partial answer, now completed" }
  ];
  await sessionRecord(factory, {
    id: "refresh-test", platform: "chatgpt", title: "Previous conversation title", cacheVersion: 1,
    messages, stableNodeKeys: [["user:old-user-1", 0], ["user:old-user-2", 1],
      ["reply-id reply-id", 2], [`user:${userId}`, 3]]
  });
  const markup = chatGPTTurn(1, "old-user-2", "Earlier question 2", "Earlier answer 2") +
    `<div data-talvt-turn-state="complete">
      <div data-chatgpt-search-unit-key="${userId}:0:user" data-chatgpt-search-message-ids="${userId}"><div data-user-message-bubble="true">New question</div></div>
      <div data-chatgpt-search-unit-key="${userId}:2:assistant" data-chatgpt-search-message-ids="reply-id reply-id"><div data-response-body="reply-id">Partial answer, now completed</div></div>
    </div>`;
  const dom = await bootChatGPT(factory, markup);
  try {
    const navigator = dom.window.__AI_CONVERSATION_NAVIGATOR__;
    const session = navigator.state.currentSession;
    assert.equal(session.messages.length, 6);
    assert.equal(session.messageMap.get("0|user").content, "Earlier question 1");
    assert.equal(session.messageMap.get("2|user").content, "New question");
    assert.equal(session.messageMap.get("2|assistant").content, "Partial answer, now completed");
    assert.deepEqual(Array.from(dom.window.document.querySelectorAll(".acn-outline-no"), n => n.textContent),
      ["#001", "#002", "#003"]);
    dom.window.document.title = "Correct current conversation title";
    await waitFor(() => session.title === "Correct current conversation title",
      "document title changes update the current session", 2000);
    assert.match(dom.window.document.querySelector(".acn-section .acn-title").textContent, /Correct current/);
    await waitFor(async () => (await sessionRecord(factory))?.messages?.length === 6,
      "the repaired cache is saved", 2500);
  } finally { dom.window.close(); }
});

test("ChatGPT preserves an unidentifiable orphan reply in backup and closes its numbering gap", async () => {
  const factory = new IDBFactory();
  await sessionRecord(factory, {
    id: "refresh-test", platform: "chatgpt", title: "Current conversation", cacheVersion: 1,
    messages: [
      { index: 0, role: "user", content: "Earlier question 1" },
      { index: 0, role: "assistant", content: "Earlier answer 1" },
      { index: 1, role: "user", content: "Earlier question 2" },
      { index: 1, role: "assistant", content: "Earlier answer 2" },
      { index: 2, role: "assistant", content: "Unknown intermediate reply" },
      { index: 3, role: "user", content: "New question" },
      { index: 3, role: "assistant", content: "New answer" }
    ], stableNodeKeys: [["user:old-user-1", 0], ["user:old-user-2", 1],
      ["obsolete-reply-id", 2], ["user:new-user", 3]]
  });
  const dom = await bootChatGPT(factory, chatGPTTurn(1, "old-user-2", "Earlier question 2") +
    chatGPTTurn(3, "new-user", "New question", "New answer"));
  try {
    const navigator = dom.window.__AI_CONVERSATION_NAVIGATOR__;
    const session = navigator.state.currentSession;
    assert.equal(session.messages.length, 6);
    assert.equal(session.messageMap.get("2|user").content, "New question");
    assert.equal(session.recoveryBackup.messages[0].content, "Unknown intermediate reply");
    assert.equal(session.stableNodeKeys.has("obsolete-reply-id"), false);
    assert.deepEqual(Array.from(dom.window.document.querySelectorAll(".acn-outline-no"), n => n.textContent),
      ["#001", "#002", "#003"]);
    navigator.collect();
    assert.equal(session.recoveryBackup.messages.length, 1, "backup is not duplicated by repeated collection");
    assert.equal(session.messages.length, 6);
  } finally { dom.window.close(); }
});
