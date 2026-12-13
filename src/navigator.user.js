// ==UserScript==
// @name         AI Conversation Navigator
// @namespace    https://github.com/local/ai-conversation-navigator
// @version      0.5.6
// @description  AI conversation collection, outline, coverage, persistence, and export
// @match        https://m365.cloud.microsoft/*
// @match        https://copilot.cloud.microsoft/*
// @match        https://chatgpt.com/*
// @run-at       document-idle
// @grant        none
// @noframes
// ==/UserScript==

(function () {
  "use strict";

  if (window.__AI_CONVERSATION_NAVIGATOR__) {
    return;
  }

  const PANEL_ID = "ai-conversation-navigator";
  const SCRIPT_VERSION = "0.5.6";
  const CHATGPT_CACHE_VERSION = 1;
  const STORAGE_NAME = "ai-conversation-navigator";
  const SESSION_STORE = "sessions";
  const SAVE_DELAY_MS = 800;
  const ROUTE_CHECK_MS = 1000;
  const SCROLL_STEP_MS = 350;
  const SCROLL_STEP_RATIO = 0.75;
  const state = {
    ready: false,
    currentConversationId: null,
    currentSession: null,
    sessions: new Map(),
    autoScrolling: false,
    previewIndex: null
  };

  let panel = null;
  const saveTimers = new Map();
  class CopilotProvider {
    match() {
      return location.hostname === "m365.cloud.microsoft" ||
        location.hostname === "copilot.cloud.microsoft";
    }

    getPlatform() {
      return "copilot";
    }

    getConversationId() {
      const match = location.pathname.match(/conversation\/([^/]+)/);
      return match ? match[1] : "unknown";
    }

    getScrollSelector(index) {
      return `[data-testid="m365-chat-llm-web-ui-chat-message"][data-acn-index="${index}"]`;
    }

    getConversationTitle() {
      return document.title.trim() || "Untitled conversation";
    }

    getMessageNodes() {
      return Array.from(document.querySelectorAll(
        '[data-testid="m365-chat-llm-web-ui-chat-message"]'
      ));
    }

    getOutermostMatches(node, selector) {
      const matches = Array.from(node.querySelectorAll(selector));
      return matches.filter((match) =>
        !matches.some((other) => other !== match && other.contains(match))
      );
    }

    getStableNodeKey(node) {
      return node.getAttribute("data-message-id") ||
        node.getAttribute("data-activity-id") ||
        node.getAttribute("data-conversation-message-id") ||
        "";
    }

    extractUserContent(node, userNodes = null) {
      const targets = userNodes || this.getContentTargets(node).userNodes;
      const text = targets
        .map((userNode) => userNode.innerText.trim())
        .filter(Boolean)
        .join("\n\n");

      if (text) {
        return text;
      }

      // Copilot renders uploaded images beside the empty chatOutput element,
      // so they must be read from the enclosing user-question container.
      const question = node.matches?.('[data-testid="chatQuestion"]')
        ? node
        : node.querySelector('[data-testid="chatQuestion"]') ||
          targets[0]?.closest('[data-testid="chatQuestion"]');
      if (!question) {
        return "";
      }

      const images = Array.from(question.querySelectorAll("img"));
      return images.map((image) => {
        const label = image.getAttribute("alt")?.trim() ||
          image.closest('[role="button"][aria-label]')?.getAttribute("aria-label")?.trim();
        return label ? `[Image: ${label}]` : "[Image]";
      }).join("\n");
    }

    assignMessageIndexes(session) {
      const nodes = this.getMessageNodes();
      if (!session) {
        return nodes;
      }

      const usersByContent = new Map(
        session.messages
          .filter((message) => message.role === "user")
          .map((message) => [message.content, message.index])
      );
      const stableKeys = session.stableNodeKeys instanceof Map
        ? session.stableNodeKeys
        : new Map();
      const assigned = new Set();
      let nextIndex = session.messages.reduce(
        (max, message) => Math.max(max, message.index + 1),
        0
      );

      nodes.forEach((node) => {
        const rawIndex = node.getAttribute("data-message-index");
        const parsedIndex = rawIndex === null || rawIndex === "" ? NaN : Number(rawIndex);
        const stableKey = this.getStableNodeKey(node);
        let index = null;

        if (Number.isInteger(parsedIndex) && parsedIndex >= 0) {
          index = parsedIndex;
        } else if (stableKey && stableKeys.has(stableKey)) {
          index = stableKeys.get(stableKey);
        }

        if (index === null) {
          const { userNodes } = this.getContentTargets(node);
          const userContent = this.extractUserContent(node, userNodes);
          if (userContent && usersByContent.has(userContent)) {
            index = usersByContent.get(userContent);
          }
        }

        if (index === null || assigned.has(index)) {
          index = nextIndex;
          nextIndex += 1;
        }

        assigned.add(index);
        if (stableKey) {
          stableKeys.set(stableKey, index);
        }
        node.dataset.acnIndex = String(index);
      });

      session.stableNodeKeys = stableKeys;
      return nodes;
    }

    getContentTargets(node) {
      const assistantNodes = this.getOutermostMatches(
        node,
        '[data-testid="markdown-reply"]'
      );
      const userNodes = this.getOutermostMatches(
        node,
        '[data-testid="chatInput"], [data-testid="chatOutput"]'
      ).filter((userNode) => !assistantNodes.some((assistantNode) =>
        userNode.contains(assistantNode) || assistantNode.contains(userNode)
      ));

      return { userNodes, assistantNodes };
    }

    extractAssistant(node) {
      const adapter = window.__ACN_CONTENT_ADAPTERS__?.copilot;
      return adapter
        ? adapter.extractAssistantContent(node)
        : { content: node.innerText.trim(), format: "text" };
    }

    collectVisibleMessages() {
      const nodes = this.assignMessageIndexes(state.currentSession);
      const messages = [];

      nodes.forEach((node, nodeIndex) => {
        const index = Number(node.dataset.acnIndex);
        const { userNodes, assistantNodes } = this.getContentTargets(node);

        const userContent = this.extractUserContent(node, userNodes);
        const assistantParts = assistantNodes.map((assistantNode) =>
          this.extractAssistant(assistantNode));
        const assistantContent = assistantParts
          .map((part) => part.content)
          .filter(Boolean)
          .join("\n\n");

        if (userContent) {
          messages.push(createMessage(index, "user", userContent));
        }

        if (assistantContent) {
          messages.push(createMessage(index, "assistant", assistantContent,
            assistantParts.every((part) => part.format === "markdown")
              ? "markdown" : "text"));
        }

        node.dataset.acnIndex = String(index);
      });

      return messages;
    }

    getLoadedIndexes() {
      const loadedIndexes = new Set();

      this.assignMessageIndexes(state.currentSession).forEach((node) => {
        loadedIndexes.add(Number(node.dataset.acnIndex));
      });

      return loadedIndexes;
    }

    getCurrentIndex() {
      let currentIndex = null;
      let largestVisibleArea = 0;

      this.assignMessageIndexes(state.currentSession).forEach((node) => {
        const index = Number(node.dataset.acnIndex);
        const rect = node.getBoundingClientRect();

        if (rect.width > 0 && rect.height > 0) {
          const visibleWidth = Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0);
          const visibleHeight = Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0);
          const visibleArea = Math.max(0, visibleWidth) * Math.max(0, visibleHeight);

          if (visibleArea > largestVisibleArea) {
            largestVisibleArea = visibleArea;
            currentIndex = index;
          }
        }
      });

      return currentIndex;
    }
  }

  class ChatGPTProvider {
    match() {
      return location.hostname.includes("chatgpt.com");
    }

    getPlatform() {
      return "chatgpt";
    }

    getConversationId() {
      const match = location.pathname.match(/\/c\/([^/?#]+)/);
      return match ? match[1] : "unknown";
    }

    getConversationTitle() {
      return document.title.trim() || "Untitled conversation";
    }

    getScrollSelector(index) {
      return `[data-talvt-turn-state][data-acn-index="${index}"][data-acn-session=${JSON.stringify(state.currentConversationId)}]`;
    }

    getMessageNodes() {
      return Array.from(document.querySelectorAll("[data-talvt-turn-state]"))
        .filter((node) => {
          const { assistantNodes } = this.getContentTargets(node);
          if (!this.extractUserContent(node) && !assistantNodes.some((reply) =>
            reply.textContent.trim() || reply.querySelector("svg,img,math"))) return false;
          // The URL can change before React removes the outgoing conversation.
          // A reused node is eligible again once its message identity changes.
          const owner = node.dataset.acnSession;
          const source = this.getStableNodeKey(node) || this.extractUserContent(node) ||
            node.textContent.trim();
          return !owner || owner === state.currentConversationId ||
            node.dataset.acnSource !== source;
        });
    }

    getOutermostMatches(node, selector) {
      const matches = Array.from(node.querySelectorAll(selector));
      return matches.filter((match) =>
        !matches.some((other) => other !== match && other.contains(match))
      );
    }

    getContentTargets(node) {
      let assistantNodes = this.getOutermostMatches(node, "[data-response-body]");
      if (!assistantNodes.length) {
        assistantNodes = this.getOutermostMatches(
          node,
          '[data-markdown-text-style="assistant-message"]'
        );
      }
      const userNodes = this.getOutermostMatches(node, '[data-user-message-bubble="true"]');
      return { userNodes, assistantNodes };
    }

    getStableNodeKey(node) {
      // Real ChatGPT keys share the user message UUID across user, reasoning
      // and assistant units. The user bubble may not exist yet while streaming.
      const unit = node.querySelector("[data-chatgpt-search-unit-key]");
      const turnId = unit?.getAttribute("data-chatgpt-search-unit-key")
        ?.match(/^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}):\d+:(?:user|assistant)$/i)?.[1];
      if (turnId) return `user:${turnId}`;
      const user = node.querySelector('[data-chatgpt-search-unit-key$=":user"]');
      const userId = user?.getAttribute("data-chatgpt-search-message-ids") ||
        node.querySelector('[data-message-author-role="user"][data-message-id]')?.getAttribute("data-message-id");
      if (userId) return `user:${userId}`;
      const ids = Array.from(node.querySelectorAll("[data-chatgpt-search-message-ids]"))
        .map((element) => element.getAttribute("data-chatgpt-search-message-ids"))
        .filter(Boolean);
      return ids.length ? ids.join(",") : "";
    }

    repairStreamingTurn(session, node) {
      const keys = [this.getStableNodeKey(node)];
      const assistantIds = Array.from(node.querySelectorAll(
        '[data-chatgpt-search-unit-key$=":assistant"][data-chatgpt-search-message-ids]'
      ), (unit) => unit.getAttribute("data-chatgpt-search-message-ids"));
      // Older captures used these reply IDs until the user bubble appeared.
      keys.push(assistantIds.join(","), ...assistantIds);
      const indexes = new Set(keys.filter(Boolean)
        .map((key) => session.stableNodeKeys.get(key)).filter(Number.isInteger));
      if (indexes.size < 2) return;
      const userIndexes = Array.from(indexes).filter((index) => session.messageMap.has(`${index}|user`));
      if (userIndexes.length !== 1) return;

      const target = Math.min(...indexes);
      const parts = session.messages.filter((message) => indexes.has(message.index));
      const merged = [];
      for (const role of ["user", "assistant"]) {
        const part = parts.filter((message) => message.role === role)
          .sort((a, b) => b.content.length - a.content.length)[0];
        if (part) merged.push(createMessage(target, role, part.content, part.format));
      }
      session.messages = session.messages.filter((message) => !indexes.has(message.index)).concat(merged);
      const ordered = Array.from(new Set(session.messages.map((message) => message.index))).sort((a, b) => a - b);
      const remap = new Map(ordered.map((index, position) => [index, position]));
      session.messages = session.messages.map((message) =>
        createMessage(remap.get(message.index), message.role, message.content, message.format));
      session.messageMap = new Map(session.messages.map((message) => [message.key, message]));
      for (const [key, index] of session.stableNodeKeys) {
        session.stableNodeKeys.set(key, remap.get(indexes.has(index) ? target : index) ?? index);
      }
      session.reindexed = true;
    }

    preserveUnpairedReplies(session, nodes) {
      const userIndexes = session.messages.filter((message) => message.role === "user")
        .map((message) => message.index);
      const lastUser = Math.max(-1, ...userIndexes);
      const liveIndexes = new Set(nodes.map((node) =>
        session.stableNodeKeys.get(this.getStableNodeKey(node))));
      const unpaired = session.messages.filter((message) => message.role === "assistant" &&
        !session.messageMap.has(`${message.index}|user`) && message.index < lastUser &&
        !liveIndexes.has(message.index));
      if (!unpaired.length) return;

      // A historical assistant-only placeholder must not consume a question
      // number. Preserve it separately when no live message ID can pair it.
      const backup = session.recoveryBackup || {
        id: session.id, title: session.title, platform: session.platform, messages: []
      };
      session.recoveryBackup = { ...backup, messages: backup.messages.concat(unpaired) };
      const removed = new Set(unpaired.map((message) => message.index));
      session.messages = session.messages.filter((message) => !removed.has(message.index));
      const ordered = Array.from(new Set(session.messages.map((message) => message.index))).sort((a, b) => a - b);
      const remap = new Map(ordered.map((index, position) => [index, position]));
      session.messages = session.messages.map((message) =>
        createMessage(remap.get(message.index), message.role, message.content, message.format));
      session.messageMap = new Map(session.messages.map((message) => [message.key, message]));
      for (const [key, index] of session.stableNodeKeys) {
        if (removed.has(index)) session.stableNodeKeys.delete(key);
        else session.stableNodeKeys.set(key, remap.get(index) ?? index);
      }
      session.reindexed = true;
    }

    extractUserContent(node, userNodes = null) {
      const targets = userNodes || this.getContentTargets(node).userNodes;
      const text = targets
        .map((userNode) => userNode.innerText.trim())
        .filter(Boolean)
        .join("\n\n");

      if (text) {
        return text;
      }

      // Image-only messages render attachments outside the text bubble.
      const holders = targets.length
        ? targets
        : this.getOutermostMatches(node, '[data-chatgpt-search-unit-key$=":user"]');
      const images = holders.flatMap((holder) => Array.from(holder.querySelectorAll("img")));
      return images.map((image) => {
        const label = image.getAttribute("alt")?.trim() ||
          image.closest('[aria-label]')?.getAttribute("aria-label")?.trim();
        return label ? `[Image: ${label}]` : "[Image]";
      }).join("\n");
    }

    assignMessageIndexes(session) {
      const nodes = this.getMessageNodes();
      if (!session) {
        return nodes;
      }

      nodes.forEach((node) => this.repairStreamingTurn(session, node));
      this.preserveUnpairedReplies(session, nodes);

      const normalize = (content) => content.replace(/\s+/g, " ").trim();
      const usersByContent = new Map();
      for (const message of session.messages.filter((message) => message.role === "user")) {
        const content = normalize(message.content);
        if (!usersByContent.has(content)) usersByContent.set(content, []);
        usersByContent.get(content).push(message.index);
      }
      const stableKeys = session.stableNodeKeys instanceof Map
        ? session.stableNodeKeys
        : new Map();
      const assigned = new Set();
      let nextIndex = session.messages.reduce(
        (max, message) => Math.max(max, message.index + 1),
        0
      );

      nodes.forEach((node) => {
        const rawIndex = node.getAttribute("data-acn-index");
        const parsedIndex = rawIndex === null || rawIndex === "" ? NaN : Number(rawIndex);
        const stableKey = this.getStableNodeKey(node);
        const nodeSource = stableKey || this.extractUserContent(node) || node.textContent.trim();
        let index = null;

        if (stableKey && stableKeys.has(stableKey)) {
          index = stableKeys.get(stableKey);
        }

        if (index === null) {
          const userContent = normalize(this.extractUserContent(node));
          const candidates = usersByContent.get(userContent) || [];
          index = candidates.find((candidate) => !assigned.has(candidate) &&
            // Equal prompts can be separate turns. A known user ID takes
            // precedence over text, even when both replies are identical.
            !Array.from(stableKeys).some(([key, value]) =>
              value === candidate && key.startsWith("user:") &&
              stableKey.startsWith("user:") && key !== stableKey)) ?? null;
        }

        if (index === null && Number.isInteger(parsedIndex) && parsedIndex >= 0 &&
          node.dataset.acnSession === session.id && node.dataset.acnSource === nodeSource) {
          index = parsedIndex;
        }

        if (index === null && Number.isInteger(parsedIndex) && parsedIndex >= 0 &&
          node.dataset.acnSession === session.id && !session.messageMap.has(`${parsedIndex}|user`)) {
          // An assistant-only provisional turn acquires its user identity.
          index = parsedIndex;
        }

        if (index === null || assigned.has(index)) {
          index = nextIndex;
          nextIndex += 1;
        }

        assigned.add(index);
        nextIndex = Math.max(nextIndex, index + 1);
        if (stableKey && stableKeys.get(stableKey) !== index) {
          stableKeys.set(stableKey, index);
          scheduleSave(session);
        }
        node.dataset.acnIndex = String(index);
        node.dataset.acnSession = session.id;
        node.dataset.acnSource = nodeSource;
      });

      session.stableNodeKeys = stableKeys;
      return nodes;
    }

    extractAssistant(node) {
      const adapter = window.__ACN_CONTENT_ADAPTERS__?.chatgpt;
      return adapter
        ? adapter.extractAssistantContent(node)
        : { content: node.innerText.trim(), format: "text" };
    }

    collectVisibleMessages() {
      const nodes = this.assignMessageIndexes(state.currentSession);
      const messages = [];

      nodes.forEach((node) => {
        const index = Number(node.dataset.acnIndex);
        const { userNodes, assistantNodes } = this.getContentTargets(node);

        const userContent = this.extractUserContent(node, userNodes);
        const assistantParts = assistantNodes.map((assistantNode) =>
          this.extractAssistant(assistantNode));
        const assistantContent = assistantParts
          .map((part) => part.content)
          .filter(Boolean)
          .join("\n\n");

        if (userContent) {
          messages.push(createMessage(index, "user", userContent));
        }

        if (assistantContent) {
          messages.push(createMessage(index, "assistant", assistantContent,
            assistantParts.every((part) => part.format === "markdown")
              ? "markdown" : "text"));
        }

        node.dataset.acnIndex = String(index);
      });

      return messages;
    }

    getLoadedIndexes() {
      const loadedIndexes = new Set();

      this.assignMessageIndexes(state.currentSession).forEach((node) => {
        loadedIndexes.add(Number(node.dataset.acnIndex));
      });

      return loadedIndexes;
    }

    getCurrentIndex() {
      let currentIndex = null;
      let largestVisibleArea = 0;

      this.assignMessageIndexes(state.currentSession).forEach((node) => {
        const index = Number(node.dataset.acnIndex);
        const rect = node.getBoundingClientRect();

        if (rect.width > 0 && rect.height > 0) {
          const visibleWidth = Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0);
          const visibleHeight = Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0);
          const visibleArea = Math.max(0, visibleWidth) * Math.max(0, visibleHeight);

          if (visibleArea > largestVisibleArea) {
            largestVisibleArea = visibleArea;
            currentIndex = index;
          }
        }
      });

      return currentIndex;
    }
  }

  const providers = [new CopilotProvider(), new ChatGPTProvider()];

  function activeProvider() {
    return providers.find((provider) => provider.match()) || null;
  }

  function createSession(id, title) {
    const provider = activeProvider();
    const platform = provider && typeof provider.getPlatform === "function"
      ? provider.getPlatform()
      : "copilot";
    return {
      id,
      title,
      platform,
      cacheVersion: platform === "chatgpt" ? CHATGPT_CACHE_VERSION : 0,
      messages: [],
      messageMap: new Map(),
      visibleMap: new Map(),
      stableNodeKeys: new Map(),
      coverage: {
        maxIndex: -1,
        missingRanges: [],
        progress: 0
      },
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
  }

  function createMessage(index, role, content, format = "text") {
    return {
      index,
      role,
      content,
      format,
      key: `${index}|${role}`
    };
  }

  function updateImageConversationTitle(session) {
    const userMessages = session.messages.filter((message) => message.role === "user");
    if (!userMessages.length) {
      return false;
    }

    const imageLabels = [];
    for (const message of userMessages) {
      const lines = message.content.split(/\r?\n/).filter(Boolean);
      if (!lines.length || lines.some((line) => !/^\[Image(?:: .*?)?\]$/.test(line))) {
        return false;
      }
      lines.forEach((line) => {
        const match = line.match(/^\[Image(?:: (.*?))?\]$/);
        imageLabels.push(match?.[1] || "");
      });
    }

    const title = imageLabels.length === 1
      ? (imageLabels[0] ? `Image: ${imageLabels[0]}` : "Image conversation")
      : `Image conversation (${imageLabels.length} images)`;
    if (session.title === title) {
      return false;
    }

    session.title = title;
    return true;
  }

  function compressRanges(values) {
    if (!values.length) {
      return [];
    }

    const ranges = [];
    let start = values[0];
    let previous = values[0];

    for (let position = 1; position < values.length; position += 1) {
      const value = values[position];
      if (value === previous + 1) {
        previous = value;
        continue;
      }

      ranges.push([start, previous]);
      start = value;
      previous = value;
    }

    ranges.push([start, previous]);
    return ranges;
  }

  function calculateCoverage(session) {
    const indexes = Array.from(new Set(
      session.messages
        .map((message) => message.index)
        .filter((index) => Number.isInteger(index) && index >= 0)
    )).sort((left, right) => left - right);

    if (!indexes.length) {
      session.coverage.maxIndex = -1;
      session.coverage.missingRanges = [];
      session.coverage.progress = 0;
      return;
    }

    const userIndexes = new Set(
      session.messages
        .filter((message) => message.role === "user")
        .map((message) => message.index)
    );
    const assistantIndexes = new Set(
      session.messages
        .filter((message) => message.role === "assistant" && message.content.trim())
        .map((message) => message.index)
    );
    const present = new Set(indexes);
    const maxIndex = indexes[indexes.length - 1];
    const missing = [];

    for (let index = 0; index <= maxIndex; index += 1) {
      if (!present.has(index) || (userIndexes.has(index) && !assistantIndexes.has(index))) {
        missing.push(index);
      }
    }

    session.coverage.maxIndex = maxIndex;
    session.coverage.missingRanges = compressRanges(missing);
    session.coverage.progress = Math.round(
      ((maxIndex + 1 - missing.length) / (maxIndex + 1)) * 100
    );
  }

  function collect() {
    // Route changes must be handled before a DOM-triggered collection, rather
    // than waiting for the periodic route check.
    if (synchronizeRoute()) return;
    const provider = activeProvider();
    const session = state.currentSession;

    if (!provider || !session) {
      return;
    }

    const messages = provider.collectVisibleMessages();
    let structureChanged = Boolean(session.reindexed);
    delete session.reindexed;
    let contentChanged = false;
    let formatChanged = false;
    session.visibleMap.clear();

    messages.forEach((message) => {
      session.visibleMap.set(message.index, true);

      const existing = session.messageMap.get(message.key);

      if (!existing) {
        session.messageMap.set(message.key, message);
        session.messages.push(message);
        structureChanged = true;
        return;
      }

      if (existing.content !== message.content || existing.format !== message.format) {
        if (message.role !== "assistant" ||
          (message.format === "markdown" && needsFormatRecovery(session, existing)) ||
          message.content.length >= existing.content.length) {
          formatChanged ||= existing.format !== message.format;
          existing.content = message.content;
          existing.format = message.format;
          contentChanged = true;
        }
      }
    });

    let titleChanged = false;
    if (session.platform === "chatgpt" && provider.getMessageNodes().length) {
      const title = provider.getConversationTitle();
      if (title && title !== session.title) {
        session.title = title;
        titleChanged = true;
      }
    }
    titleChanged = updateImageConversationTitle(session) || titleChanged;

    if (structureChanged || titleChanged) {
      session.updatedAt = Date.now();
      if (structureChanged) {
        session.messages.sort(sortMessages);
        calculateCoverage(session);
      }
      scheduleSave(session);
      renderPanel();
    } else if (contentChanged) {
      session.updatedAt = Date.now();
      scheduleSave(session);
      if (formatChanged) {
        renderPanel();
      } else {
        updateJumpStates();
      }
    } else {
      updateJumpStates();
    }

    decorateMessageNodes();
  }

  function sortMessages(left, right) {
    if (left.index !== right.index) {
      return left.index - right.index;
    }

    if (left.role === right.role) {
      return left.key.localeCompare(right.key);
    }

    return left.role === "user" ? -1 : 1;
  }

  function switchSession(id, title, promoteDraft = false) {
    let session = state.sessions.get(id);
    const provider = activeProvider();
    const previous = state.currentSession;

    if (provider?.getPlatform() === "chatgpt") {
      if (id === "unknown") {
        // Each visit to New chat starts an independent, empty conversation.
        session = createSession(id, title);
        state.sessions.set(id, session);
      } else if (promoteDraft && !session && previous?.id === "unknown") {
        // ChatGPT assigns /c/<id> after the first message. Preserve that draft
        // and transfer its DOM ownership to the newly assigned conversation.
        session = previous;
        session.id = id;
        state.sessions.delete("unknown");
        state.sessions.set(id, session);
        document.querySelectorAll('[data-acn-session="unknown"]').forEach((node) => {
          node.dataset.acnSession = id;
        });
        scheduleSave(session);
      }
    }

    if (!session) {
      session = createSession(id, title);
      state.sessions.set(id, session);
    }

    if (title && title !== session.title) {
      session.title = title;
      session.updatedAt = Date.now();
      scheduleSave(session);
    }

    state.currentConversationId = id;
    state.currentSession = session;
    if (session.cacheNeedsSave) {
      delete session.cacheNeedsSave;
      scheduleSave(session);
    }
    state.autoScrolling = false;
    closePreview();
    collect();
    renderPanel();
  }

  function synchronizeRoute({ promoteDraft = false } = {}) {
    if (!state.ready) return false;
    const provider = activeProvider();
    if (!provider) return false;
    const id = provider.getConversationId();
    if (id === state.currentConversationId) return false;
    switchSession(id, provider.getConversationTitle(), promoteDraft);
    return true;
  }

  function monitorRoute() {
    for (const method of ["pushState", "replaceState"]) {
      const original = history[method];
      history[method] = function (...args) {
        const result = Reflect.apply(original, this, args);
        synchronizeRoute({ promoteDraft: method === "replaceState" });
        return result;
      };
    }
    window.addEventListener("popstate", synchronizeRoute);
    setInterval(synchronizeRoute, ROUTE_CHECK_MS);
  }

  function monitorDom() {
    let timer = 0;
    const observer = new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(collect, 250);
    });

    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true
    });
    if (document.head) observer.observe(document.head, {
      childList: true, subtree: true, characterData: true
    });
  }

  function monitorScroll() {
    let timer = 0;
    window.addEventListener("scroll", () => {
      clearTimeout(timer);
      timer = setTimeout(collect, 300);
    }, { capture: true, passive: true });
  }

  function openDatabase() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(STORAGE_NAME, 1);

      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(SESSION_STORE)) {
          database.createObjectStore(SESSION_STORE, { keyPath: "id" });
        }
      };

      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  function serializeSession(session) {
    const { stableNodeKeys, cacheNeedsSave, reindexed, ...record } = session;

    return {
      ...record,
      stableNodeKeys: Array.from(stableNodeKeys.entries()),
      messageMap: Array.from(session.messageMap.entries()),
      visibleMap: []
    };
  }

  function hydrateSession(record) {
    const session = createSession(record.id, record.title);
    session.platform = record.platform || "copilot";
    const records = Array.isArray(record.messages) ? record.messages : [];
    const messageMap = new Map();

    records.forEach((message) => {
      const content = String(message.content || "").trim();
      if (!content || !Number.isFinite(Number(message.index))) {
        return;
      }

      const normalized = createMessage(
        Number(message.index),
        message.role === "assistant" ? "assistant" : "user",
        content,
        message.format === "markdown" ? "markdown" : "text"
      );
      messageMap.set(normalized.key, normalized);
    });

    session.messages = Array.from(messageMap.values()).sort(sortMessages);
    session.messageMap = messageMap;
    session.stableNodeKeys = new Map(
      (Array.isArray(record.stableNodeKeys) ? record.stableNodeKeys : [])
        .filter((entry) => Array.isArray(entry) && typeof entry[0] === "string" &&
          Number.isInteger(entry[1]) && entry[1] >= 0)
    );
    session.createdAt = record.createdAt || session.createdAt;
    session.updatedAt = record.updatedAt || session.updatedAt;
    if (session.platform === "chatgpt") {
      session.cacheVersion = CHATGPT_CACHE_VERSION;
      session.recoveryBackup = record.recoveryBackup || null;
      if (record.cacheVersion !== CHATGPT_CACHE_VERSION) {
        // Older versions could persist messages under the wrong conversation.
        // Their membership cannot be inferred from cached text. Keep a backup
        // instead of mixing unverified history with newly collected messages.
        if (session.messages.length && !session.recoveryBackup) {
          session.recoveryBackup = {
            id: session.id,
            title: session.title,
            platform: session.platform,
            messages: session.messages,
            createdAt: session.createdAt,
            updatedAt: session.updatedAt
          };
        }
        session.messages = [];
        session.messageMap = new Map();
        session.stableNodeKeys = new Map();
        session.cacheNeedsSave = true;
      }
    }
    calculateCoverage(session);
    return session;
  }

  function scheduleSave(session) {
    const id = session.id;
    clearTimeout(saveTimers.get(id));
    saveTimers.set(id, setTimeout(() => {
      saveTimers.delete(id);
      saveSession(session).catch((error) => {
        console.warn("[AI Conversation Navigator] save failed", error);
      });
    }, SAVE_DELAY_MS));
  }

  async function saveSession(session) {
    const database = await openDatabase();

    return new Promise((resolve, reject) => {
      const transaction = database.transaction(SESSION_STORE, "readwrite");
      transaction.objectStore(SESSION_STORE).put(serializeSession(session));

      transaction.oncomplete = () => {
        database.close();
        resolve();
      };

      transaction.onerror = () => {
        database.close();
        reject(transaction.error);
      };
    });
  }

  async function loadSessions() {
    const database = await openDatabase();

    return new Promise((resolve, reject) => {
      const transaction = database.transaction(SESSION_STORE, "readonly");
      const request = transaction.objectStore(SESSION_STORE).getAll();

      request.onsuccess = () => {
        database.close();
        request.result
          .map(hydrateSession)
          .forEach((session) => state.sessions.set(session.id, session));
        resolve();
      };

      request.onerror = () => {
        database.close();
        reject(request.error);
      };
    });
  }

  function buildOutline(session) {
    return session.messages
      .filter((message) => message.role === "user")
      .sort(sortMessages)
      .map((message) => ({
        index: message.index,
        title: message.content.slice(0, 60).replace(/\s+/g, " ").trim()
      }));
  }

  function getCacheState(session, index) {
    const user = session.messageMap.get(`${index}|user`);
    const assistant = session.messageMap.get(`${index}|assistant`);
    const hasUser = Boolean(user && user.content && user.content.trim());
    const hasAssistant = Boolean(assistant && assistant.content && assistant.content.trim());

    return {
      user,
      assistant,
      hasUser,
      hasAssistant,
      complete: hasUser && hasAssistant
    };
  }

  function needsFormatRecovery(session, message) {
    if (!message || message.role !== "assistant") {
      return false;
    }
    const adapter = window.__ACN_CONTENT_ADAPTERS__?.[session.platform];
    return message.format !== "markdown" ||
      Boolean(adapter?.looksLikeTextCache?.(message.content));
  }

  function escapeHtml(value) {
    return String(value)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll("\"", "&quot;")
      .replaceAll("'", "&#39;");
  }

  function ensurePanel() {
    if (panel) {
      return;
    }

    panel = document.createElement("div");
    panel.id = PANEL_ID;
    panel.className = "collapsed";
    panel.innerHTML = `
      <div class="acn-panel">
        <div class="acn-resize-handle" data-resize></div>
        <div class="acn-header">
          <span class="acn-label">Navigator <small>v${SCRIPT_VERSION}</small></span>
          <button class="acn-toggle" type="button">Show</button>
        </div>
        <div class="acn-body"></div>
      </div>
      <div class="acn-preview" hidden></div>
    `;

    const style = document.createElement("style");
    style.textContent = `
      #${PANEL_ID} {
        position: fixed;
        right: 18px;
        bottom: 18px;
        z-index: 2147483000;
        font: 12px/1.45 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        color: #24292f;
      }
      #${PANEL_ID} .acn-panel {
        width: min(360px, calc(100vw - 36px));
        height: min(72vh, 640px);
        max-width: calc(100vw - 36px);
        max-height: calc(100vh - 36px);
        position: relative;
        display: flex;
        flex-direction: column;
        overflow: hidden;
        background: #fff;
        border: 1px solid #d0d7de;
        border-radius: 10px;
        box-shadow: 0 10px 30px rgba(9, 30, 66, .18);
      }
      #${PANEL_ID}.collapsed .acn-body {
        display: none;
      }
      #${PANEL_ID}.collapsed .acn-panel {
        width: auto !important;
        height: auto !important;
      }
      #${PANEL_ID} .acn-resize-handle {
        position: absolute;
        top: 0;
        left: 0;
        width: 18px;
        height: 18px;
        cursor: nwse-resize;
        touch-action: none;
        z-index: 2;
        background: linear-gradient(135deg, #d0d7de 25%, transparent 25%);
        border-top-left-radius: 10px;
      }
      #${PANEL_ID} .acn-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 8px 10px;
        background: #f6f8fa;
        border-bottom: 1px solid #d0d7de;
      }
      #${PANEL_ID}.collapsed .acn-header {
        border-bottom: 0;
      }
      #${PANEL_ID} button {
        border: 1px solid #d0d7de;
        border-radius: 6px;
        background: #fff;
        color: #24292f;
        cursor: pointer;
        padding: 4px 8px;
      }
      #${PANEL_ID} button:hover {
        background: #f3f4f6;
      }
      #${PANEL_ID} .acn-label {
        font-weight: 650;
      }
      #${PANEL_ID} .acn-label small {
        color: #6b7280;
        font-size: 10px;
        font-weight: 500;
      }
      #${PANEL_ID} .acn-body {
        flex: 1;
        min-height: 0;
        display: flex;
        flex-direction: column;
        overflow: auto;
        padding: 10px 10px 0;
      }
      #${PANEL_ID} .acn-section {
        margin-bottom: 14px;
        flex-shrink: 0;
      }
      #${PANEL_ID} h3 {
        margin: 0 0 6px;
        font-size: 12px;
        text-transform: uppercase;
        color: #57606a;
      }
      #${PANEL_ID} .acn-actions {
        display: flex;
        gap: 6px;
        flex-wrap: wrap;
      }
      #${PANEL_ID} p {
        margin: 0 0 8px;
      }
      #${PANEL_ID} .acn-outline-section {
        flex: 1;
        min-height: 0;
        display: flex;
        flex-direction: column;
        margin-bottom: 0;
      }
      #${PANEL_ID} .acn-outline {
        flex: 1;
        min-height: 0;
        overflow: auto;
        border: 1px solid #eaeef2;
        border-radius: 6px;
      }
      #${PANEL_ID} .acn-outline-item {
        display: grid;
        grid-template-columns: minmax(0, 1fr) 22px 22px 32px;
        align-items: center;
        width: 100%;
        gap: 6px;
        border: 0;
        border-bottom: 1px solid #eaeef2;
        border-radius: 0;
        overflow: hidden;
      }
      #${PANEL_ID} .acn-outline-item:last-child {
        border-bottom: 0;
      }
      #${PANEL_ID} .acn-outline-jump {
        display: grid;
        grid-template-columns: auto minmax(0, 1fr);
        align-items: center;
        gap: 6px;
        min-width: 0;
        border: 0;
        border-radius: 0;
        background: transparent;
        padding: 6px 8px;
        text-align: left;
      }
      #${PANEL_ID} .acn-outline-jump[aria-disabled="true"] {
        cursor: not-allowed;
        opacity: .55;
      }
      #${PANEL_ID} .acn-outline-no {
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
        font-size: 11px;
        white-space: nowrap;
      }
      #${PANEL_ID} .acn-status-chip {
        border: 1px solid #d0d7de;
        border-radius: 999px;
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
        font-size: 10px;
        width: 22px;
        height: 18px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        white-space: nowrap;
      }
      #${PANEL_ID} .acn-outline-item[data-loaded="yes"] .acn-view-chip {
        border-color: #91caff;
        background: #e6f4ff;
        color: #0958d9;
      }
      #${PANEL_ID} .acn-outline-item[data-loaded="no"] .acn-view-chip {
        border-color: #d0d7de;
        background: #f6f8fa;
        color: #57606a;
      }
      #${PANEL_ID} .acn-outline-item[data-cache="cached"] .acn-cache-chip {
        border-color: #b7eb8f;
        background: #f6ffed;
        color: #389e0d;
      }
      #${PANEL_ID} .acn-outline-item[data-cache="partial"] .acn-cache-chip {
        border-color: #ff9c6e;
        background: #fff2e8;
        color: #ad4e00;
      }
      #${PANEL_ID} .acn-outline-item[data-current="true"] {
        background: #ddf4ff;
      }
      #${PANEL_ID} .acn-outline-item[data-current="true"] .acn-outline-jump {
        background: transparent;
      }
      #${PANEL_ID} .acn-outline-preview {
        margin-right: 6px;
        font-size: 11px;
        padding: 2px 6px;
      }
      #${PANEL_ID} .acn-outline-preview:disabled {
        cursor: not-allowed;
        opacity: .55;
      }
      #${PANEL_ID} .acn-outline-title {
        overflow: hidden;
        white-space: nowrap;
        text-overflow: ellipsis;
      }
      [data-acn-sequence]::before {
        content: "#" attr(data-acn-sequence);
        display: inline-block;
        margin-right: 6px;
        padding: 1px 5px;
        border: 1px solid #91caff;
        border-radius: 4px;
        background: #e6f4ff;
        color: #0958d9;
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
        font-size: 11px;
        font-weight: 650;
        line-height: 16px;
        vertical-align: baseline;
      }
      #${PANEL_ID} .empty {
        color: #57606a;
      }
      #${PANEL_ID} .acn-preview {
        position: fixed;
        inset: 0;
        z-index: 2147483100;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 24px;
        background: rgba(9, 30, 66, .45);
      }
      #${PANEL_ID} .acn-preview[hidden] {
        display: none;
      }
      #${PANEL_ID}.collapsed .acn-resize-handle {
        display: none;
      }
      #${PANEL_ID} .acn-preview-card {
        width: min(860px, 94vw);
        max-height: min(88vh, 960px);
        display: flex;
        flex-direction: column;
        overflow: hidden;
        border: 1px solid #d0d7de;
        border-radius: 10px;
        background: #fff;
        box-shadow: 0 20px 60px rgba(9,30,66,.28);
      }
      #${PANEL_ID} .acn-preview-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 10px 12px;
        border-bottom: 1px solid #d0d7de;
        background: #f6f8fa;
      }
      #${PANEL_ID} .acn-preview-body {
        overflow: auto;
        padding: 18px 22px;
        background: #f8fafc;
      }
      #${PANEL_ID} .acn-preview-turn {
        margin-bottom: 16px;
        padding: 18px 20px;
        border: 1px solid #e1e7ef;
        border-radius: 9px;
        background: #fff;
        box-shadow: 0 1px 3px rgba(9, 30, 66, .05);
      }
      #${PANEL_ID} .acn-preview-turn:last-child {
        margin-bottom: 0;
      }
      #${PANEL_ID} .acn-preview-role {
        margin: 0 0 14px;
        padding-bottom: 9px;
        border-bottom: 1px solid #eaeef2;
        color: #475569;
        font-size: 12px;
        font-weight: 650;
      }
      #${PANEL_ID} .acn-preview-legacy-note {
        margin: 0 0 14px;
        padding: 9px 11px;
        border: 1px solid #f7d6a1;
        border-radius: 6px;
        background: #fff8e8;
        color: #7c4a03;
        font-size: 12px;
        line-height: 1.5;
      }
      #${PANEL_ID} .acn-preview-content {
        color: #1f2937;
        font-size: 14px;
        line-height: 1.7;
        overflow-wrap: anywhere;
      }
      #${PANEL_ID} .acn-preview-content > :first-child { margin-top: 0; }
      #${PANEL_ID} .acn-preview-content > :last-child { margin-bottom: 0; }
      #${PANEL_ID} .acn-preview-content p { margin: 0 0 12px; }
      #${PANEL_ID} .acn-preview-content h1,
      #${PANEL_ID} .acn-preview-content h2,
      #${PANEL_ID} .acn-preview-content h3,
      #${PANEL_ID} .acn-preview-content h4 {
        margin: 22px 0 10px;
        line-height: 1.35;
        color: #111827;
        font-weight: 700;
      }
      #${PANEL_ID} .acn-preview-content h1 { font-size: 22px; }
      #${PANEL_ID} .acn-preview-content h2 { font-size: 19px; }
      #${PANEL_ID} .acn-preview-content h3 { font-size: 16px; }
      #${PANEL_ID} .acn-preview-content h4 { font-size: 14px; }
      #${PANEL_ID} .acn-preview-content ul,
      #${PANEL_ID} .acn-preview-content ol { margin: 8px 0 14px; padding-left: 24px; }
      #${PANEL_ID} .acn-preview-content li { margin: 4px 0; }
      #${PANEL_ID} .acn-preview-content li > p { margin: 0 0 5px; }
      #${PANEL_ID} .acn-preview-content blockquote {
        margin: 14px 0;
        padding: 9px 14px;
        border-left: 3px solid #93b4df;
        border-radius: 0 5px 5px 0;
        background: #f4f8fd;
        color: #475569;
      }
      #${PANEL_ID} .acn-preview-content blockquote > :last-child { margin-bottom: 0; }
      #${PANEL_ID} .acn-preview-content a { color: #0969da; text-decoration: none; }
      #${PANEL_ID} .acn-preview-content a:hover { text-decoration: underline; }
      #${PANEL_ID} .acn-preview-content code {
        padding: 2px 5px;
        border-radius: 4px;
        background: #edf2f7;
        font: 12px/1.5 ui-monospace, SFMono-Regular, Consolas, monospace;
      }
      #${PANEL_ID} .acn-preview-content pre {
        margin: 14px 0;
        padding: 14px 16px;
        overflow-x: auto;
        border: 1px solid #e0e7ef;
        border-radius: 7px;
        background: #f6f8fa;
      }
      #${PANEL_ID} .acn-preview-content pre code {
        padding: 0;
        background: transparent;
        white-space: pre;
      }
      #${PANEL_ID} .acn-preview-content table {
        display: block;
        max-width: 100%;
        margin: 14px 0;
        overflow-x: auto;
        border-collapse: collapse;
      }
      #${PANEL_ID} .acn-preview-content th,
      #${PANEL_ID} .acn-preview-content td {
        padding: 7px 11px;
        border: 1px solid #dbe3ec;
        text-align: left;
        vertical-align: top;
      }
      #${PANEL_ID} .acn-preview-content th { background: #f1f5f9; font-weight: 650; }
      #${PANEL_ID} .acn-preview-content tr:nth-child(even) { background: #fafbfd; }
      #${PANEL_ID} .acn-preview-content hr { border: 0; border-top: 1px solid #e1e7ef; margin: 20px 0; }
      #${PANEL_ID} .acn-preview-content img { max-width: 100%; height: auto; }
      #${PANEL_ID} .acn-preview-content .katex { font-size: 1.08em; }
      #${PANEL_ID} .acn-preview-content .katex-display,
      #${PANEL_ID} .acn-preview-content .eqn {
        max-width: 100%;
        margin: 16px 0;
        padding: 8px 0;
        overflow-x: auto;
        overflow-y: hidden;
      }
    `;

    panel.appendChild(style);
    document.documentElement.appendChild(panel);

    panel.querySelector(".acn-toggle").addEventListener("click", () => {
      panel.classList.toggle("collapsed");
      panel.querySelector(".acn-toggle").textContent = panel.classList.contains("collapsed")
        ? "Show"
        : "Hide";
      renderPanel();
    });

    panel.addEventListener("click", async (event) => {
      const button = event.target.closest("button[data-action]");
      if (!button) {
        return;
      }

      const action = button.dataset.action;

      if (action === "export") {
        exportMarkdown();
      } else if (action === "export-cache-backup") {
        const backup = state.currentSession?.recoveryBackup;
        if (backup) exportMarkdown({ ...backup, title: `${backup.title} (previous cache)` });
      } else if (action === "autoscroll") {
        await toggleAutoScroll();
      } else if (action === "goto") {
        const outlineItem = button.closest(".acn-outline-item");
        if (outlineItem && outlineItem.dataset.loaded !== "yes") {
          return;
        }
        scrollToMessage(Number(button.dataset.index));
      } else if (action === "preview") {
        showPreview(Number(button.dataset.index));
      } else if (action === "close-preview") {
        closePreview();
      }
    });

    const resizeHandle = panel.querySelector(".acn-resize-handle");
    resizeHandle.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      const panelCard = panel.querySelector(".acn-panel");
      const startRect = panelCard.getBoundingClientRect();
      const startX = event.clientX;
      const startY = event.clientY;
      const startWidth = startRect.width;
      const startHeight = startRect.height;
      const minWidth = 300;
      const minHeight = 200;
      const maxWidth = Math.max(minWidth, window.innerWidth - 36);
      const maxHeight = Math.max(minHeight, window.innerHeight - 36);

      const onPointerMove = (moveEvent) => {
        panelCard.style.width = `${Math.min(maxWidth, Math.max(minWidth, startWidth + startX - moveEvent.clientX))}px`;
        panelCard.style.height = `${Math.min(maxHeight, Math.max(minHeight, startHeight + startY - moveEvent.clientY))}px`;
      };

      const stopResize = () => {
        resizeHandle.removeEventListener("pointermove", onPointerMove);
        resizeHandle.removeEventListener("pointerup", stopResize);
        resizeHandle.removeEventListener("pointercancel", stopResize);
      };

      resizeHandle.setPointerCapture(event.pointerId);
      resizeHandle.addEventListener("pointermove", onPointerMove);
      resizeHandle.addEventListener("pointerup", stopResize);
      resizeHandle.addEventListener("pointercancel", stopResize);
    });

    panel.querySelector(".acn-preview").addEventListener("click", (event) => {
      if (event.target === panel.querySelector(".acn-preview")) {
        closePreview();
      }
    });

    panel.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        closePreview();
      }
    });
  }

  function renderPanel() {
    if (!panel) {
      return;
    }

    const session = state.currentSession;
    const body = panel.querySelector(".acn-body");

    if (!session) {
      body.innerHTML = `<p class="empty">No supported conversation detected.</p>`;
      return;
    }

    const outline = buildOutline(session);
    const missing = session.coverage.missingRanges
      .slice(0, 5)
      .map((range) => range[0] === range[1] ? `${range[0]}` : `${range[0]}-${range[1]}`);
    const legacyReplies = session.messages.filter((message) =>
      needsFormatRecovery(session, message)).length;
    const previousBodyScrollTop = body.scrollTop;
    const previousOutline = body.querySelector(".acn-outline");
    const previousOutlineScrollTop = previousOutline ? previousOutline.scrollTop : 0;

    body.innerHTML = `
      <div class="acn-section">
        <h3>Session</h3>
        <div class="acn-title">${escapeHtml(session.title)}</div>
        <p>ID: <code>${escapeHtml(session.id)}</code></p>
      </div>
      <div class="acn-section">
        <h3>Coverage</h3>
        <p>
          Messages: ${session.messages.length} /
          Max index: ${Math.max(0, session.coverage.maxIndex)} /
          Progress: ${session.coverage.progress}%
        </p>
        <p>
          ${missing.length ? `Missing: ${escapeHtml(missing.join(", "))}` : "Coverage complete"}
        </p>
        ${legacyReplies ? `<p>${legacyReplies} cached replies may need recapture. Reload this page and try Auto scroll to refresh their formatting.</p>` : ""}
        ${session.recoveryBackup ? `<p>Previous cache saved separately. Use Auto scroll to recapture this conversation, or Export previous cache to keep the old content.</p>` : ""}
      </div>
      <div class="acn-section">
        <h3>Actions</h3>
        <div class="acn-actions">
          <button type="button" data-action="export">Export MD</button>
          <button type="button" data-action="autoscroll">${state.autoScrolling ? "Stop scroll" : "Auto scroll"}</button>
          ${session.recoveryBackup ? `<button type="button" data-action="export-cache-backup">Export previous cache</button>` : ""}
        </div>
      </div>
      <div class="acn-section acn-outline-section">
        <h3>Outline</h3>
        ${outline.length ? `<div class="acn-outline">${outline.map((item) => `
          <div class="acn-outline-item" data-index="${item.index}" data-loaded="no" data-cache="partial" data-current="false">
            <button class="acn-outline-jump" type="button" data-action="goto" data-index="${item.index}">
              <span class="acn-outline-no">#${String(item.index + 1).padStart(3, "0")}</span>
              <span class="acn-outline-title">${escapeHtml(item.title || "(empty)")}</span>
            </button>
            <span class="acn-status-chip acn-view-chip" title="Loaded and jumpable">–</span>
            <span class="acn-status-chip acn-cache-chip" title="User and Assistant cached">◐</span>
            <button class="acn-outline-preview" type="button" data-action="preview" data-index="${item.index}" disabled title="Preview cached turn" aria-label="Preview cached turn">
              👁
            </button>
          </div>
        `).join("")}</div>` : `<p class="empty">No user messages yet.</p>`}
      </div>
    `;

    const nextOutline = body.querySelector(".acn-outline");
    if (nextOutline) {
      nextOutline.scrollTop = previousOutlineScrollTop;
    }
    body.scrollTop = previousBodyScrollTop;
    updateJumpStates();
  }

  function updateJumpStates() {
    if (!panel) {
      return;
    }

    const provider = activeProvider();
    const session = state.currentSession;
    if (!provider || !session) {
      return;
    }

    const loadedIndexes = provider.getLoadedIndexes();
    const currentIndex = provider.getCurrentIndex();

    panel.querySelectorAll(".acn-outline-item[data-index]").forEach((item) => {
      const index = Number(item.dataset.index);
      const cache = getCacheState(session, index);
      const loaded = loadedIndexes.has(index);

      item.dataset.loaded = loaded ? "yes" : "no";
      item.dataset.cache = cache.complete ? "cached" : "partial";
      item.dataset.current = index === currentIndex ? "true" : "false";
      item.setAttribute("aria-current", index === currentIndex ? "true" : "false");
      item.title = loaded ? "Click to jump" : "Not loaded in DOM; cannot jump";

      const viewChip = item.querySelector(".acn-view-chip");
      const cacheChip = item.querySelector(".acn-cache-chip");
      const previewButton = item.querySelector(".acn-outline-preview");
      const outlineJump = item.querySelector(".acn-outline-jump");

      if (outlineJump) {
        outlineJump.setAttribute("aria-disabled", loaded ? "false" : "true");
        outlineJump.title = loaded ? "Click to jump" : "Not loaded in DOM; cannot jump";
      }

      if (viewChip) {
        viewChip.textContent = loaded ? "↗" : "–";
        viewChip.title = loaded ? "Loaded in DOM" : "Not loaded in DOM";
        viewChip.setAttribute("aria-label", viewChip.title);
      }
      if (cacheChip) {
        cacheChip.textContent = cache.complete ? "✓" : "◐";
        cacheChip.title = cache.complete ? "User and Assistant cached" : "Assistant not fully cached";
      }
      if (previewButton) {
        previewButton.disabled = !cache.complete;
      }
    });
  }

  function showPreview(index) {
    const session = state.currentSession;
    if (!panel || !session) {
      return;
    }

    const cache = getCacheState(session, index);
    if (!cache.complete) {
      return;
    }

    const sequence = String(index + 1).padStart(3, "0");
    const preview = panel.querySelector(".acn-preview");
    const render = window.__ACN_PREVIEW_RENDERER__?.renderMarkdown ||
      ((content) => `<p>${escapeHtml(content)}</p>`);
    const legacyAssistant = needsFormatRecovery(session, cache.assistant);
    const adapter = window.__ACN_CONTENT_ADAPTERS__?.[session.platform];
    const assistantPreview = legacyAssistant && adapter?.prepareLegacyPreview
      ? adapter.prepareLegacyPreview(cache.assistant.content)
      : cache.assistant.content;
    state.previewIndex = index;
    preview.innerHTML = `
      <div class="acn-preview-card" role="dialog" aria-modal="true">
        <div class="acn-preview-header">
          <div>
            <strong>#${sequence} Cached preview</strong>
            <div class="acn-title">${escapeHtml(session.title)}</div>
          </div>
          <button type="button" data-action="close-preview">Close</button>
        </div>
        <div class="acn-preview-body">
          <div class="acn-preview-turn">
            <p class="acn-preview-role">#${sequence} User</p>
            <div class="acn-preview-content">${render(cache.user.content)}</div>
          </div>
          <div class="acn-preview-turn">
            <p class="acn-preview-role">#${sequence} Assistant</p>
            ${legacyAssistant ? `<p class="acn-preview-legacy-note">This cached reply may have incomplete formatting. Reload this page and try Auto scroll to recapture the original rendering.</p>` : ""}
            <div class="acn-preview-content">${render(assistantPreview)}</div>
          </div>
        </div>
      </div>
    `;
    preview.hidden = false;
    window.__ACN_PREVIEW_RENDERER__?.renderDiagrams?.(preview);
    preview.querySelector("button[data-action=\"close-preview\"]").focus();
  }

  function closePreview() {
    if (!panel) {
      return;
    }

    const preview = panel.querySelector(".acn-preview");
    preview.hidden = true;
    preview.innerHTML = "";
    state.previewIndex = null;
  }

  function decorateMessageNodes() {
    const provider = activeProvider();
    if (!provider) {
      return;
    }

    const nodes = provider.assignMessageIndexes(state.currentSession);

    nodes.forEach((node) => {
      const index = Number(node.dataset.acnIndex);
      const sequence = String(index + 1).padStart(3, "0");
      const { userNodes } = provider.getContentTargets(node);

      node.querySelectorAll("[data-acn-sequence]").forEach((contentNode) => {
        delete contentNode.dataset.acnSequence;
      });

      node.dataset.acnIndex = String(index);

      userNodes.forEach((contentNode, contentNodeIndex) => {
        if (contentNodeIndex > 0) {
          return;
        }
        contentNode.dataset.acnSequence = sequence;
      });
    });
  }

  function findScrollContainers() {
    const candidates = Array.from(document.querySelectorAll("body *"))
      .filter((element) => {
        const style = getComputedStyle(element);
        return ["auto", "scroll"].includes(style.overflowY) &&
          element.scrollHeight > element.clientHeight + 80 &&
          element.clientWidth > 100 &&
          element.clientHeight > 100;
      });

    const documentElement = document.scrollingElement;
    if (documentElement && documentElement.scrollHeight > documentElement.clientHeight + 80) {
      candidates.push(documentElement);
    }

    candidates.sort((left, right) =>
      (right.scrollHeight - right.clientHeight) - (left.scrollHeight - left.clientHeight)
    );
    return candidates;
  }

  function delay(duration) {
    return new Promise((resolve) => setTimeout(resolve, duration));
  }

  async function toggleAutoScroll() {
    if (state.autoScrolling) {
      state.autoScrolling = false;
      renderPanel();
      return;
    }

    const containers = findScrollContainers();
    if (!containers.length) {
      console.warn("[AI Conversation Navigator] no scroll container found");
      return;
    }

    const container = containers[0];
    const step = Math.max(160, Math.round(container.clientHeight * SCROLL_STEP_RATIO));
    state.autoScrolling = true;
    renderPanel();

    try {
      container.scrollTop = 0;
      await delay(SCROLL_STEP_MS);
      collect();

      while (
        state.autoScrolling &&
        container.scrollTop + container.clientHeight < container.scrollHeight - 2
      ) {
        container.scrollTop = Math.min(
          container.scrollHeight,
          container.scrollTop + step
        );
        await delay(SCROLL_STEP_MS);
        collect();
      }
    } finally {
      state.autoScrolling = false;
      renderPanel();
    }
  }

  function scrollToMessage(index) {
    const provider = activeProvider();
    const selector = provider && typeof provider.getScrollSelector === "function"
      ? provider.getScrollSelector(index)
      : `[data-acn-index="${index}"]`;
    const node = document.querySelector(selector);

    if (!node) {
      return;
    }

    node.scrollIntoView({
      behavior: "smooth",
      block: "start"
    });
  }

  function exportMarkdown(session = state.currentSession) {
    if (!session) {
      return;
    }

    const messages = [...session.messages]
      .filter((message) => message.content && message.content.trim())
      .sort(sortMessages);
    const adapter = window.__ACN_CONTENT_ADAPTERS__?.[session.platform];
    const markdown = [
      "---",
      `platform: ${session.platform}`,
      `title: "${session.title.replace(/"/g, '\\"')}"`,
      `exported_at: ${new Date().toISOString()}`,
      "---",
      ""
    ];

    messages.forEach((message) => {
      markdown.push(
        `## ${String(message.index + 1).padStart(3, "0")} ${message.role === "user" ? "User" : "Assistant"}`
      );
      markdown.push("");
      const content = needsFormatRecovery(session, message) &&
        adapter?.prepareLegacyPreview
        ? adapter.prepareLegacyPreview(message.content)
        : message.content;
      markdown.push(content);
      markdown.push("");
    });

    const blob = new Blob([markdown.join("\n")], {
      type: "text/markdown;charset=utf-8"
    });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `${session.title.replace(/[\\/:*?"<>|]/g, "_") || "conversation"}.md`;
    link.click();
    URL.revokeObjectURL(link.href);
  }

  async function start() {
    ensurePanel();
    renderPanel();

    try {
      await loadSessions();
    } catch (error) {
      console.warn("[AI Conversation Navigator] load failed", error);
    }

    state.ready = true;
    monitorRoute();
    monitorDom();
    monitorScroll();

    const provider = activeProvider();
    if (provider) {
      switchSession(provider.getConversationId(), provider.getConversationTitle());
    } else {
      renderPanel();
    }
  }

  window.__AI_CONVERSATION_NAVIGATOR__ = {
    version: SCRIPT_VERSION,
    state,
    collect,
    exportMarkdown,
    toggleAutoScroll,
    calculateCoverage
  };

  start();
})();
