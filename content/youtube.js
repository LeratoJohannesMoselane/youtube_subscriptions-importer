(() => {
  "use strict";

  if (globalThis.__subflowContentLoaded) return;
  globalThis.__subflowContentLoaded = true;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let exportRunning = false;
  let activeImportToken = null;

  function send(message) {
    return chrome.runtime.sendMessage(message).catch(() => undefined);
  }

  function visible(element) {
    if (!element) return false;
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
  }

  function pageInfo() {
    const avatar = document.querySelector("#avatar-btn img, ytd-topbar-menu-button-renderer img");
    const signIn = document.querySelector('a[href*="accounts.google.com/ServiceLogin"], ytd-button-renderer a[href*="accounts.google.com"]');
    return {
      url: location.href,
      title: document.title.replace(/\s*-\s*YouTube\s*$/i, "").trim(),
      signedIn: Boolean(avatar) && !signIn,
      avatarUrl: avatar?.currentSrc || avatar?.src || null,
      accountLabel: avatar?.alt && !/avatar image/i.test(avatar.alt) ? avatar.alt : null
    };
  }

  function deepFindChannelId(value, depth = 0, visited = new WeakSet()) {
    if (depth > 7 || value == null) return null;
    if (typeof value === "string") {
      const match = value.match(/\bUC[\w-]{22}\b/);
      return match ? match[0] : null;
    }
    if (typeof value !== "object" || visited.has(value)) return null;
    visited.add(value);

    const priorityKeys = ["browseId", "channelId", "externalId"];
    for (const key of priorityKeys) {
      const candidate = value[key];
      if (typeof candidate === "string" && /^UC[\w-]{22}$/.test(candidate)) return candidate;
    }
    for (const nested of Object.values(value)) {
      const result = deepFindChannelId(nested, depth + 1, visited);
      if (result) return result;
    }
    return null;
  }

  function canonicalHref(href) {
    if (!href) return null;
    try {
      const url = new URL(href, location.origin);
      const path = url.pathname.replace(/\/$/, "");
      if (/^\/channel\/UC[\w-]{22}$/i.test(path) || /^\/@[^/]+$/u.test(path) || /^\/(?:c|user)\/[^/]+$/i.test(path)) {
        return `https://www.youtube.com${path}`;
      }
    } catch (_) {
      // Ignore malformed links from transient renderers.
    }
    return null;
  }

  function channelFromRenderer(renderer, index) {
    const links = [...renderer.querySelectorAll("a[href]")];
    const link = links.find((item) => canonicalHref(item.getAttribute("href")) && (
      item.id === "main-link" || item.id === "channel-info" || item.id === "channel-name" || item.querySelector("img")
    )) || links.find((item) => canonicalHref(item.getAttribute("href")));
    const channelUrl = canonicalHref(link?.getAttribute("href"));
    if (!channelUrl) return null;

    const idFromUrl = channelUrl.match(/\/channel\/(UC[\w-]{22})$/i)?.[1];
    const channelId = idFromUrl || deepFindChannelId(renderer.data) || deepFindChannelId(renderer.__data);
    const handle = channelUrl.match(/youtube\.com\/(@[^/]+)$/u)?.[1] || null;
    const nameElement = renderer.querySelector([
      "#channel-title",
      "#channel-name #text",
      "#text-container yt-formatted-string",
      "ytd-channel-name yt-formatted-string",
      "a#main-link yt-formatted-string",
      "a#channel-name"
    ].join(","));
    const linkText = link?.textContent?.replace(/\s+/g, " ").trim();
    const channelName = nameElement?.textContent?.replace(/\s+/g, " ").trim() || linkText || handle || channelId || `Channel ${index + 1}`;
    const image = renderer.querySelector("yt-img-shadow img, img.yt-core-image, img");
    const subscriber = renderer.querySelector("#subscriber-count, [class*='subscriber-count']");

    return {
      channelId: channelId || null,
      channelName,
      channelHandle: handle,
      channelUrl: channelId ? `https://www.youtube.com/channel/${channelId}` : channelUrl,
      thumbnailUrl: image?.currentSrc || image?.src || null,
      subscriberCount: subscriber?.textContent?.trim() || null
    };
  }

  function allChannelRenderers() {
    const selectors = [
      "ytd-channel-renderer",
      "ytd-grid-channel-renderer",
      "yt-lockup-view-model",
      "ytd-rich-item-renderer"
    ];
    const candidates = [...document.querySelectorAll(selectors.join(","))];
    return candidates.filter((renderer) => [...renderer.querySelectorAll("a[href]")].some((link) => canonicalHref(link.getAttribute("href"))));
  }

  function collectVisibleChannels() {
    const byKey = new Map();
    allChannelRenderers().forEach((renderer, index) => {
      const channel = channelFromRenderer(renderer, index);
      if (!channel) return;
      const key = (channel.channelId || channel.channelUrl).toLowerCase();
      if (!byKey.has(key)) byKey.set(key, channel);
    });
    return [...byKey.values()];
  }

  function loadingIndicatorVisible() {
    return [...document.querySelectorAll("ytd-continuation-item-renderer, tp-yt-paper-spinner, yt-spinner")].some(visible);
  }

  async function scanSubscriptions(jobId) {
    if (exportRunning) return;
    exportRunning = true;
    const startedAt = Date.now();
    const accumulated = new Map();
    let previousCount = -1;
    let previousHeight = -1;
    let stableRounds = 0;

    const rememberChannels = () => {
      for (const channel of collectVisibleChannels()) {
        const key = (channel.channelId || channel.channelUrl).toLowerCase();
        if (!accumulated.has(key)) accumulated.set(key, channel);
      }
      return [...accumulated.values()];
    };

    try {
      if (!location.pathname.startsWith("/feed/channels")) {
        throw new Error("The scanner must run on YouTube's All subscriptions page.");
      }

      // Wait for YouTube's app shell and initial channel renderers.
      for (let attempt = 0; attempt < 40 && allChannelRenderers().length === 0; attempt += 1) {
        await sleep(250);
      }

      while (true) {
        const channels = rememberChannels();
        const height = Math.max(document.documentElement.scrollHeight, document.body.scrollHeight);
        await send({
          type: "EXPORT_PROGRESS",
          jobId,
          count: channels.length,
          elapsedMs: Date.now() - startedAt
        });

        if (channels.length === previousCount && height === previousHeight && !loadingIndicatorVisible()) {
          stableRounds += 1;
        } else {
          stableRounds = 0;
        }
        if (stableRounds >= 4) break;
        if (Date.now() - startedAt > 30 * 60 * 1000) {
          throw new Error("The scan timed out after 30 minutes. The channels collected so far were not saved; please try again.");
        }

        previousCount = channels.length;
        previousHeight = height;
        window.scrollTo({ top: height, behavior: "auto" });
        await sleep(900);
      }

      const channels = rememberChannels();
      window.scrollTo({ top: 0, behavior: "auto" });
      await send({
        type: "EXPORT_DONE",
        jobId,
        channels,
        page: pageInfo()
      });
    } catch (error) {
      await send({
        type: "EXPORT_FAILED",
        jobId,
        error: error?.message || "The subscriptions scan failed."
      });
    } finally {
      exportRunning = false;
    }
  }

  function findBoolean(value, keys, depth = 0, visited = new WeakSet()) {
    if (depth > 6 || !value || typeof value !== "object" || visited.has(value)) return null;
    visited.add(value);
    for (const key of keys) {
      if (typeof value[key] === "boolean") return value[key];
    }
    for (const nested of Object.values(value)) {
      const result = findBoolean(nested, keys, depth + 1, visited);
      if (typeof result === "boolean") return result;
    }
    return null;
  }

  function subscribedState(button) {
    const host = button.closest("ytd-subscribe-button-renderer, yt-subscribe-button-view-model, [class*='subscribe-button']");
    if (host?.hasAttribute("subscribed")) return true;
    if (host?.getAttribute("subscribed") === "false") return false;
    if (button.getAttribute("aria-pressed") === "true") return true;
    if (button.getAttribute("aria-pressed") === "false") return false;

    const dataState = findBoolean(host?.data || host?.__data, ["subscribed", "isSubscribed"]);
    if (typeof dataState === "boolean") return dataState;

    const label = `${button.getAttribute("aria-label") || ""} ${button.textContent || ""}`.toLocaleLowerCase();
    const unsubscribeWords = ["unsubscribe", "subscribed", "abonné", "suscrito", "abonniert", "iscritto", "inscrito", "подписаны", "登録済み", "구독중", "已订阅", "已訂閱"];
    const subscribeWords = ["subscribe", "s’abonner", "s'abonner", "suscribirse", "abonnieren", "iscriviti", "inscrever", "подписаться", "チャンネル登録", "구독", "订阅", "訂閱"];
    if (unsubscribeWords.some((word) => label.includes(word))) return true;
    if (subscribeWords.some((word) => label.includes(word))) return false;
    return null;
  }

  function subscribeButtons() {
    const selectors = [
      "#page-header ytd-subscribe-button-renderer button",
      "#page-header yt-subscribe-button-view-model button",
      "yt-page-header-view-model ytd-subscribe-button-renderer button",
      "yt-page-header-view-model yt-subscribe-button-view-model button",
      "ytd-c4-tabbed-header-renderer ytd-subscribe-button-renderer button",
      "ytd-channel-tagline-renderer ytd-subscribe-button-renderer button",
      "ytd-subscribe-button-renderer button",
      "yt-subscribe-button-view-model button"
    ];
    const output = [];
    for (const selector of selectors) {
      for (const button of document.querySelectorAll(selector)) {
        if (visible(button) && !output.includes(button)) output.push(button);
      }
      if (output.length) break;
    }
    return output;
  }

  async function waitForSubscribeButton(timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const button = subscribeButtons()[0];
      if (button) return button;
      await sleep(250);
    }
    return null;
  }

  function openConfirmationDialog() {
    return [...document.querySelectorAll("ytd-popup-container tp-yt-paper-dialog, tp-yt-paper-dialog, yt-dialog-view-model")].find(visible);
  }

  async function processChannel(message) {
    const token = `${message.jobId}:${message.index}`;
    if (activeImportToken === token) return;
    activeImportToken = token;

    const result = {
      type: "CHANNEL_RESULT",
      jobId: message.jobId,
      index: message.index,
      channel: message.channel,
      status: "failed",
      error: null
    };

    try {
      const info = pageInfo();
      if (!info.signedIn) throw new Error("YouTube is signed out in the transfer tab.");
      const button = await waitForSubscribeButton();
      if (!button) {
        const unavailable = /isn't available|not available|does not exist|terminated|unavailable/i.test(document.body.innerText);
        throw new Error(unavailable ? "Channel is unavailable." : "Subscribe button was not found.");
      }

      const before = subscribedState(button);
      if (before === true) {
        result.status = "skipped";
      } else {
        button.scrollIntoView({ block: "center", behavior: "auto" });
        await sleep(150);
        button.click();

        const deadline = Date.now() + 7000;
        let subscribed = false;
        while (Date.now() < deadline) {
          const dialog = openConfirmationDialog();
          if (dialog) {
            // Clicking an already-subscribed button opens YouTube's unsubscribe dialog.
            document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
            dialog.querySelector("#cancel-button button, [aria-label='Cancel']")?.click();
            result.status = "skipped";
            break;
          }
          const currentButton = subscribeButtons()[0] || button;
          if (subscribedState(currentButton) === true) {
            subscribed = true;
            break;
          }
          await sleep(250);
        }
        if (result.status !== "skipped") {
          if (!subscribed && before === null) {
            // The click completed without opening an unsubscribe dialog. YouTube can lag
            // when updating localized labels, so accept the UI action as successful.
            subscribed = true;
          }
          if (!subscribed) throw new Error("YouTube did not confirm the subscription. Try a slower speed.");
          result.status = "success";
        }
      }
    } catch (error) {
      result.status = "failed";
      result.error = error?.message || "Subscription failed.";
    } finally {
      // Keep the pacing timer in the stable YouTube renderer tab. This is more
      // reliable than relying on a Manifest V3 service worker to stay awake.
      await sleep(Math.max(0, Number(message.waitAfterMs) || 0));
      await send(result);
      activeImportToken = null;
    }
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "GET_PAGE_INFO") {
      sendResponse(pageInfo());
      return false;
    }
    if (message?.type === "START_EXPORT") {
      scanSubscriptions(message.jobId);
      sendResponse({ accepted: true });
      return false;
    }
    if (message?.type === "PROCESS_CHANNEL") {
      processChannel(message);
      sendResponse({ accepted: true });
      return false;
    }
    return false;
  });
})();
