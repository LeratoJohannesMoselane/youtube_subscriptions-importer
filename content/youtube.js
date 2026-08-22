(() => {
  "use strict";

  const ext = globalThis.browser || globalThis.chrome;
  if (globalThis.__subflowContentLoaded) return;
  globalThis.__subflowContentLoaded = true;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let exportRunning = false;
  let activeImportToken = null;

  function send(message) {
    return ext.runtime.sendMessage(message).catch(() => undefined);
  }

  function visible(element) {
    if (!element) return false;
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return style.display !== "none" &&
      style.visibility !== "hidden" &&
      style.opacity !== "0" &&
      (rect.width > 0 || element.offsetWidth > 0) &&
      (rect.height > 0 || element.offsetHeight > 0);
  }

  function stableAvatarUrl(value) {
    if (!value) return null;
    try {
      const url = new URL(value, location.origin);
      url.search = "";
      return url.toString().replace(/=s\d+(?:-c-k-c0x00ffffff-no-rj)?$/i, "").replace(/=w\d+-h\d+.*$/i, "");
    } catch (_) {
      return String(value).replace(/=s\d+.*$/i, "");
    }
  }

  function quickAccountIdentity() {
    const avatarControl = document.querySelector("#avatar-btn, ytd-topbar-menu-button-renderer button, yt-img-shadow#avatar");
    const avatar = avatarControl?.querySelector?.("img") || document.querySelector("#avatar-btn img, ytd-topbar-menu-button-renderer img");
    const signIn = document.querySelector('a[href*="accounts.google.com/ServiceLogin"], a[href*="/signin"], ytd-button-renderer a[href*="accounts.google.com"]');
    const avatarUrl = avatar?.currentSrc || avatar?.src || null;
    const accountLabel = avatar?.alt && !/avatar image/i.test(avatar.alt) ? avatar.alt.trim() : null;
    const avatarFingerprint = stableAvatarUrl(avatarUrl);
    return {
      signedIn: Boolean(avatarControl) || !signIn,
      name: accountLabel,
      handle: null,
      avatarUrl,
      avatarFingerprint,
      fingerprint: avatarFingerprint || (accountLabel ? `name:${accountLabel.toLocaleLowerCase()}` : null)
    };
  }

  function pageInfo() {
    const account = quickAccountIdentity();
    return {
      url: location.href,
      title: document.title.replace(/\s*-\s*YouTube\s*$/i, "").trim(),
      signedIn: account.signedIn,
      avatarUrl: account.avatarUrl,
      accountLabel: account.name,
      account
    };
  }

  async function readAccountIdentity() {
    const quick = quickAccountIdentity();
    if (!quick.signedIn) return quick;
    const existingName = document.querySelector("yt-multi-page-menu-section-renderer #account-name");
    const existing = document.querySelector("ytd-active-account-header-renderer") || existingName?.closest("yt-multi-page-menu-section-renderer");
    const avatarButton = document.querySelector("#avatar-btn, ytd-topbar-menu-button-renderer button");
    let openedMenu = false;
    if (!existing && avatarButton) {
      avatarButton.click();
      openedMenu = true;
    }

    let header = existing;
    for (let attempt = 0; attempt < 30 && !header; attempt += 1) {
      await sleep(100);
      header = document.querySelector("ytd-active-account-header-renderer, yt-multi-page-menu-section-renderer");
    }

    const name = header?.querySelector("#account-name, yt-formatted-string#account-name")?.textContent?.replace(/\s+/g, " ").trim() || quick.name;
    const handle = header?.querySelector("#channel-handle, yt-formatted-string#channel-handle")?.textContent?.trim() || null;
    const menuAvatar = header?.querySelector("img");
    const avatarUrl = menuAvatar?.currentSrc || menuAvatar?.src || quick.avatarUrl;
    const avatarFingerprint = stableAvatarUrl(avatarUrl);
    const fingerprint = handle
      ? `handle:${handle.toLocaleLowerCase()}`
      : avatarFingerprint || (name ? `name:${name.toLocaleLowerCase()}` : quick.fingerprint);

    if (openedMenu) {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
      await sleep(100);
    }
    return { signedIn: true, name: name || "YouTube account", handle, avatarUrl, avatarFingerprint, fingerprint };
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

  async function scanSubscriptions(jobId, mode = "export") {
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
          type: mode === "preflight" ? "PREFLIGHT_PROGRESS" : "EXPORT_PROGRESS",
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
      const account = await readAccountIdentity();
      await send({
        type: mode === "preflight" ? "PREFLIGHT_DONE" : "EXPORT_DONE",
        jobId,
        channels,
        page: pageInfo(),
        account
      });
    } catch (error) {
      await send({
        type: mode === "preflight" ? "PREFLIGHT_FAILED" : "EXPORT_FAILED",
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
    const host = button.closest?.("ytd-subscribe-button-renderer, yt-subscribe-button-view-model, [class*='subscribe-button']");
    if (host?.hasAttribute("subscribed") || host?.classList.contains("subscribed")) return true;
    if (host?.getAttribute("subscribed") === "false") return false;
    if (button.getAttribute?.("aria-pressed") === "true") return true;
    if (button.getAttribute?.("aria-pressed") === "false") return false;

    // YouTube's current view-model UI uses Filled for Subscribe and Tonal for
    // Subscribed. Both kebab-case and CSS-module class variants exist in A/B tests.
    const classes = `${button.className || ""} ${host?.className || ""}`;
    if (/ytSpecButtonShapeNextTonal|yt-spec-button-shape-next--tonal/i.test(classes)) return true;
    if (/ytSpecButtonShapeNextFilled|yt-spec-button-shape-next--filled/i.test(classes)) return false;

    const dataState = findBoolean(host?.data || host?.__data, ["subscribed", "isSubscribed"]);
    if (typeof dataState === "boolean") return dataState;

    const label = `${button.getAttribute?.("aria-label") || ""} ${button.textContent || ""}`.toLocaleLowerCase();
    const unsubscribeWords = ["unsubscribe", "subscribed", "abonné", "suscrito", "abonniert", "iscritto", "inscrito", "подписаны", "登録済み", "구독중", "已订阅", "已訂閱"];
    const subscribeWords = ["subscribe", "s’abonner", "s'abonner", "suscribirse", "abonnieren", "iscriviti", "inscrever", "подписаться", "チャンネル登録", "구독", "订阅", "訂閱"];
    if (unsubscribeWords.some((word) => label.includes(word))) return true;
    if (subscribeWords.some((word) => label.includes(word))) return false;

    const scope = host || button.parentElement;
    if (scope?.querySelector?.("#notification-preference-button, [aria-label*='notification' i]")) return true;
    return null;
  }

  function buttonsInside(host) {
    if (!host) return [];
    const output = [...host.querySelectorAll("button")];
    if (host.matches?.("button, paper-button")) output.unshift(host);
    for (const shape of host.querySelectorAll("yt-button-shape, button-view-model, yt-animated-action")) {
      if (shape.shadowRoot) output.push(...shape.shadowRoot.querySelectorAll("button, paper-button"));
    }
    if (host.shadowRoot) output.push(...host.shadowRoot.querySelectorAll("button, paper-button"));
    return output;
  }

  function subscribeButtons() {
    const output = [];
    const add = (button) => {
      if (button && visible(button) && !button.disabled && !output.includes(button)) output.push(button);
    };

    // Prefer the dedicated renderer/view-model. This works independently of
    // YouTube's language and avoids accidentally choosing a Subscribe button
    // from a recommended channel lower on the page.
    const hostSelectors = [
      "#page-header yt-subscribe-button-view-model",
      "#page-header ytd-subscribe-button-renderer",
      "yt-page-header-view-model yt-subscribe-button-view-model",
      "yt-page-header-view-model ytd-subscribe-button-renderer",
      "ytd-c4-tabbed-header-renderer yt-subscribe-button-view-model",
      "ytd-c4-tabbed-header-renderer ytd-subscribe-button-renderer",
      "#channel-header yt-subscribe-button-view-model",
      "#channel-header ytd-subscribe-button-renderer",
      "yt-subscribe-button-view-model",
      "ytd-subscribe-button-renderer"
    ];
    for (const selector of hostSelectors) {
      for (const host of document.querySelectorAll(selector)) buttonsInside(host).forEach(add);
      if (output.length) return output;
    }

    const fallbackSelectors = [
      "#subscribe-button-shape button",
      "#subscribe-button button",
      "#owner button[aria-label]",
      "#page-header button[aria-label]",
      "yt-page-header-view-model button[aria-label]"
    ];
    for (const selector of fallbackSelectors) {
      for (const button of document.querySelectorAll(selector)) {
        const label = `${button.getAttribute("aria-label") || ""} ${button.textContent || ""}`.toLocaleLowerCase();
        if (/subscri|suscrib|abonn|iscriv|inscrev|подпис|登録|구독|订阅|訂閱/i.test(label)) add(button);
      }
      if (output.length) return output;
    }
    return output;
  }

  async function waitForSubscribeButton(timeoutMs = 30000) {
    const immediate = subscribeButtons()[0];
    if (immediate) return immediate;

    return new Promise((resolve) => {
      let finished = false;
      const done = (button) => {
        if (finished) return;
        finished = true;
        observer.disconnect();
        clearInterval(interval);
        clearTimeout(timeout);
        resolve(button || null);
      };
      const check = () => {
        const button = subscribeButtons()[0];
        if (button) done(button);
      };
      const observer = new MutationObserver(check);
      observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
      const interval = setInterval(check, 350);
      const timeout = setTimeout(() => done(null), timeoutMs);
      check();
    });
  }

  function openConfirmationDialog() {
    return [...document.querySelectorAll("ytd-popup-container tp-yt-paper-dialog, tp-yt-paper-dialog, yt-dialog-view-model")].find(visible);
  }

  function dismissConsentBanner() {
    const consent = [...document.querySelectorAll("button")].find((button) => {
      const label = `${button.textContent || ""} ${button.getAttribute("aria-label") || ""}`.trim();
      return /^(accept all|i agree|agree|accept|tout accepter|alle akzeptieren|aceptar todo)$/i.test(label);
    });
    if (consent && visible(consent)) consent.click();
  }

  function pageProblem() {
    const text = document.body?.innerText?.toLocaleLowerCase() || "";
    const botCheck = location.pathname.startsWith("/sorry") ||
      /confirm (?:that )?you(?:'|’)re not a (?:bot|robot)|unusual traffic|robot check/.test(text) ||
      Boolean(document.querySelector('iframe[src*="recaptcha"], #captcha-form'));
    if (botCheck) return "YouTube is asking for a bot check. Complete it in the work tab, then retry this channel.";

    const signInLink = document.querySelector('a[href*="accounts.google.com"], a[href*="/signin"]');
    const avatarControl = document.querySelector("#avatar-btn, ytd-topbar-menu-button-renderer button, yt-img-shadow#avatar");
    if (signInLink && !avatarControl) return "YouTube is signed out in the transfer tab.";
    if (!/^\/(?:@|channel\/|c\/|user\/)/.test(location.pathname)) return "YouTube redirected away from the channel page.";
    return null;
  }

  function activateButton(button) {
    button.scrollIntoView({ block: "center", behavior: "auto" });
    button.focus?.({ preventScroll: true });
    const rect = button.getBoundingClientRect();
    const eventOptions = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
      button: 0,
      buttons: 1
    };
    button.dispatchEvent(new MouseEvent("mouseover", eventOptions));
    button.dispatchEvent(new MouseEvent("mousedown", eventOptions));
    button.dispatchEvent(new MouseEvent("mouseup", { ...eventOptions, buttons: 0 }));
    // Native click creates exactly one click event while preserving YouTube's
    // framework listeners. The pointer events above only prepare hover/focus.
    button.click();
  }

  async function unsubscribeFromChannel(button, result) {
    const before = subscribedState(button);
    if (before === false) {
      result.status = "skipped";
      result.verified = true;
      return;
    }
    if (before !== true) {
      throw new Error("Rollback could not safely verify that this channel is subscribed. No click was made.");
    }

    await sleep(250);
    activateButton(button);
    let dialog = null;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      dialog = openConfirmationDialog();
      if (dialog) break;
      const menuItem = [...document.querySelectorAll("ytd-menu-popup-renderer tp-yt-paper-item, tp-yt-paper-listbox tp-yt-paper-item, [role='menuitem']")]
        .find((item) => /unsubscribe|se désabonner|anular suscripción|abbestellen|подписк|登録解除/i.test(item.textContent || ""));
      if (menuItem) {
        menuItem.click();
        await sleep(250);
      }
      await sleep(150);
    }
    if (!dialog) throw new Error("Rollback could not open YouTube's unsubscribe confirmation. No change was made.");

    const confirm = dialog.querySelector("#confirm-button button, button[aria-label*='Unsubscribe' i]") ||
      [...dialog.querySelectorAll("button")].find((item) => /unsubscribe|confirm|se désabonner|anular suscripción/i.test(item.textContent || ""));
    if (!confirm) throw new Error("Rollback could not identify the unsubscribe confirmation button. No change was made.");
    confirm.click();

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const currentButton = subscribeButtons()[0] || button;
      if (subscribedState(currentButton) === false) {
        result.status = "success";
        result.verified = true;
        return;
      }
      await sleep(250);
    }
    throw new Error("YouTube did not verify the rollback. Check this channel manually.");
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
      error: null,
      verified: false,
      pageUrl: location.href,
      pageTitle: document.title || null,
      diagnostic: null
    };

    try {
      // Do not gate the click on avatar detection: YouTube uses several top-bar
      // experiments where a signed-in account has no conventional avatar <img>.
      // The subscribe control (or a resulting sign-in dialog) is authoritative.
      await sleep(700);
      const activeAccount = quickAccountIdentity();
      const expectedAccount = message.expectedAccount;
      if (expectedAccount?.avatarFingerprint && activeAccount.avatarFingerprint &&
          expectedAccount.avatarFingerprint !== activeAccount.avatarFingerprint) {
        throw new Error(`Account Guard stopped the transfer: YouTube switched away from ${expectedAccount.name || expectedAccount.handle || "the verified destination account"}.`);
      }
      dismissConsentBanner();
      const button = await waitForSubscribeButton();
      if (!button) {
        const problem = pageProblem();
        const unavailable = /isn't available|not available|does not exist|terminated|unavailable/i.test(document.body.innerText);
        throw new Error(problem || (unavailable ? "Channel is unavailable." : "Subscribe button was not found after waiting 30 seconds."));
      }

      if (message.action === "unsubscribe") {
        await unsubscribeFromChannel(button, result);
      } else {
        const before = subscribedState(button);
        if (before === true) {
          result.status = "skipped";
          result.verified = true;
        } else {
          await sleep(250);
          activateButton(button);

        const deadline = Date.now() + 10000;
        let subscribed = false;
        while (Date.now() < deadline) {
          const dialog = openConfirmationDialog();
          if (dialog) {
            const dialogText = dialog.textContent?.toLocaleLowerCase() || "";
            if (/sign in|log in|iniciar sesión|se connecter|anmelden/i.test(dialogText)) {
              throw new Error("YouTube requires you to sign in before subscribing.");
            }
            if (/unsubscribe|unsubscribing|cancel subscription|se désabonner|anular suscripción/i.test(dialogText)) {
              // Clicking an already-subscribed button opens YouTube's unsubscribe dialog.
              document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
              dialog.querySelector("#cancel-button button, [aria-label='Cancel']")?.click();
              result.status = "skipped";
              result.verified = true;
              break;
            }
          }
          const currentButton = subscribeButtons()[0] || button;
          if (subscribedState(currentButton) === true) {
            subscribed = true;
            break;
          }
          await sleep(250);
        }
        if (result.status !== "skipped") {
          if (!subscribed) throw new Error("YouTube did not verify the subscription. Account state was left unchanged in the receipt; try Safe mode.");
          result.status = "success";
          result.verified = true;
        }
        }
      }
    } catch (error) {
      result.status = "failed";
      result.error = error?.message || "Subscription failed.";
      result.pageUrl = location.href;
      result.pageTitle = document.title || null;
      result.diagnostic = {
        readyState: document.readyState,
        visibility: document.visibilityState,
        subscribeHosts: document.querySelectorAll("yt-subscribe-button-view-model, ytd-subscribe-button-renderer").length,
        candidateButtons: subscribeButtons().length
      };
    } finally {
      // Keep the pacing timer in the stable YouTube renderer tab. This is more
      // reliable than relying on a Manifest V3 service worker to stay awake.
      await sleep(Math.max(0, Number(message.waitAfterMs) || 0));
      await send(result);
      activeImportToken = null;
    }
  }

  ext.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "GET_PAGE_INFO") {
      sendResponse(pageInfo());
      return false;
    }
    if (message?.type === "GET_ACCOUNT_IDENTITY") {
      readAccountIdentity().then(sendResponse).catch((error) => sendResponse({ signedIn: false, error: error.message }));
      return true;
    }
    if (message?.type === "START_EXPORT") {
      scanSubscriptions(message.jobId, message.mode || "export");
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
