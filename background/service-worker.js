"use strict";

const ext = globalThis.browser || globalThis.chrome;
if (!globalThis.SubflowCore && typeof importScripts === "function") {
  importScripts("../shared/core.js");
}

const Core = globalThis.SubflowCore;
const DASHBOARD_URL = ext.runtime.getURL("dashboard/index.html");
const NEXT_ALARM = "subflow-next";
const WATCHDOG_ALARM = "subflow-watchdog";

const DEFAULT_SETTINGS = {
  preset: "balanced",
  delayMs: 2500,
  batchSize: 25,
  batchPauseMs: 15000,
  closeWorkTab: true
};

function nowIso() {
  return new Date().toISOString();
}

function channelAliases(channel) {
  return [
    Core.channelKey(channel),
    channel?.channelId || null,
    channel?.channelHandle ? `handle:${channel.channelHandle.toLocaleLowerCase()}` : null,
    channel?.channelUrl ? channel.channelUrl.toLocaleLowerCase() : null
  ].filter(Boolean);
}

function uid(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

async function getState() {
  const data = await ext.storage.local.get([
    "library",
    "backups",
    "history",
    "settings",
    "exportJob",
    "preflightJob",
    "importJob",
    "destinationAccount",
    "transferPlan",
    "receipts"
  ]);
  return {
    library: data.library || null,
    backups: data.backups || [],
    history: data.history || [],
    receipts: data.receipts || [],
    settings: { ...DEFAULT_SETTINGS, ...(data.settings || {}) },
    exportJob: data.exportJob || null,
    preflightJob: data.preflightJob || null,
    importJob: data.importJob || null,
    destinationAccount: data.destinationAccount || null,
    transferPlan: data.transferPlan || null
  };
}

async function setBadge(text = "", color = "#25A18E") {
  await ext.action.setBadgeBackgroundColor({ color });
  await ext.action.setBadgeText({ text: String(text) });
}

async function openDashboard(view = "") {
  const targetUrl = view ? `${DASHBOARD_URL}#${view}` : DASHBOARD_URL;
  const tabs = await ext.tabs.query({ url: `${DASHBOARD_URL}*` });
  if (tabs[0]) {
    const tab = await ext.tabs.update(tabs[0].id, { url: targetUrl, active: true });
    if (tabs[0].windowId) await ext.windows.update(tabs[0].windowId, { focused: true });
    return tab;
  }
  return ext.tabs.create({ url: targetUrl, active: true });
}

async function detectYouTubeAccount() {
  const tabs = await ext.tabs.query({ url: ["https://www.youtube.com/*", "https://youtube.com/*"] });
  if (!tabs.length) throw new Error("Open YouTube and switch to the destination account first.");
  const candidates = tabs.sort((a, b) => Number(b.active) - Number(a.active) || (b.lastAccessed || 0) - (a.lastAccessed || 0));
  let lastError = null;
  for (const tab of candidates) {
    try {
      const account = await sendYouTubeMessage(tab.id, { type: "GET_ACCOUNT_IDENTITY" });
      if (account?.signedIn && account.fingerprint) return { account, tab };
      lastError = account?.error || "YouTube appears to be signed out.";
    } catch (error) {
      lastError = error.message;
    }
  }
  throw new Error(await youtubeConnectionError(lastError || "Subflow could not identify the active YouTube account. Reload YouTube and try again."));
}

async function verifyDestinationAccount() {
  const state = await getState();
  const { account, tab } = await detectYouTubeAccount();
  const source = state.library?.account;
  const sameFingerprint = source?.fingerprint && account.fingerprint === source.fingerprint;
  const sameAvatar = source?.avatarFingerprint && account.avatarFingerprint && source.avatarFingerprint === account.avatarFingerprint;
  if (sameFingerprint || sameAvatar) {
    throw new Error(`Account Guard: ${account.name || account.handle || "this account"} is the source account. Switch YouTube to the receiving account first.`);
  }
  const verified = { ...account, verifiedAt: nowIso(), tabId: tab.id };
  const keepPlan = state.transferPlan?.destinationAccount?.fingerprint === verified.fingerprint;
  await ext.storage.local.set({
    destinationAccount: verified,
    transferPlan: keepPlan ? state.transferPlan : null
  });
  return verified;
}

async function youtubeConnectionError(fallback, cause = null) {
  try {
    const allowed = await ext.permissions.contains({ origins: ["https://www.youtube.com/*", "https://youtube.com/*"] });
    if (!allowed) return "Firefox needs permission to access YouTube. Open the Subflow popup and click Allow YouTube access.";
  } catch (_) {
    // Required Chromium host permissions do not need a runtime request.
  }
  return cause?.message ? `${fallback} (${cause.message})` : fallback;
}

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function sendYouTubeMessage(tabId, message) {
  let lastError = null;
  let injectionAttempted = false;

  // tabs.onUpdated can report "complete" just before Firefox's document_idle
  // content script has registered its message listener. Retry that race first.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      return await ext.tabs.sendMessage(tabId, message);
    } catch (error) {
      lastError = error;
    }

    // Firefox can also leave a declarative content script detached after an
    // MV3 optional host permission is granted. Inject the same idempotent
    // bridge once as a fallback; Chrome/Edge simply skip this without the
    // optional scripting permission.
    if (!injectionAttempted && attempt >= 3 && ext.scripting?.executeScript) {
      injectionAttempted = true;
      try {
        await ext.scripting.executeScript({
          target: { tabId },
          files: ["content/youtube.js"]
        });
      } catch (error) {
        lastError = error;
      }
    }
    await wait(250);
  }

  throw new Error(`YouTube content bridge did not start after 5 seconds: ${lastError?.message || "no message receiver"}`);
}

function sanitizeSettings(input) {
  const settings = { ...DEFAULT_SETTINGS, ...(input || {}) };
  settings.delayMs = Math.min(30000, Math.max(800, Number(settings.delayMs) || DEFAULT_SETTINGS.delayMs));
  settings.batchSize = Math.min(500, Math.max(1, Number(settings.batchSize) || DEFAULT_SETTINGS.batchSize));
  settings.batchPauseMs = Math.min(10 * 60 * 1000, Math.max(0, Number(settings.batchPauseMs) || 0));
  settings.closeWorkTab = settings.closeWorkTab !== false;
  return settings;
}

async function startExport() {
  const state = await getState();
  if (["launching", "running"].includes(state.exportJob?.status)) {
    throw new Error("A subscription scan is already running.");
  }
  if (["running", "paused"].includes(state.importJob?.status)) {
    throw new Error("Finish or cancel the current transfer before scanning another account.");
  }
  if (["launching", "running"].includes(state.preflightJob?.status)) {
    throw new Error("Wait for the destination preflight to finish first.");
  }

  const job = {
    id: uid("export"),
    status: "launching",
    count: 0,
    startedAt: nowIso(),
    updatedAt: nowIso(),
    tabId: null,
    error: null
  };
  await ext.storage.local.set({ exportJob: job });
  await setBadge("…", "#377DFF");

  const tab = await ext.tabs.create({
    url: "https://www.youtube.com/feed/channels",
    active: false
  });
  job.tabId = tab.id;
  job.updatedAt = nowIso();
  await ext.storage.local.set({ exportJob: job });
  if (tab.status === "complete") await beginExportInTab(job, tab.id);
  return job;
}

async function beginExportInTab(job, tabId) {
  if (!job || job.status !== "launching") return;
  job.status = "running";
  job.updatedAt = nowIso();
  await ext.storage.local.set({ exportJob: job });
  try {
    await sendYouTubeMessage(tabId, { type: "START_EXPORT", jobId: job.id });
  } catch (error) {
    job.status = "failed";
    job.error = await youtubeConnectionError("Subflow could not connect to YouTube. Reload the YouTube tab and try again.", error);
    job.updatedAt = nowIso();
    await ext.storage.local.set({ exportJob: job });
    await setBadge("!", "#D45B45");
  }
}

async function finishExport(message, sender) {
  const state = await getState();
  const job = state.exportJob;
  if (!job || job.id !== message.jobId || !["running", "launching"].includes(job.status)) return;

  const channels = Core.dedupeChannels(message.channels || []);
  if (!message.page?.signedIn) {
    job.status = "failed";
    job.error = "YouTube is signed out. Sign in to the source account and scan again.";
    job.updatedAt = nowIso();
    await ext.storage.local.set({ exportJob: job });
    await setBadge("!", "#D45B45");
    return;
  }

  const createdAt = nowIso();
  const account = message.account || message.page?.account || null;
  const previousSnapshot = state.backups.find((item) =>
    item.source === "youtube-scan" && account?.fingerprint && item.account?.fingerprint === account.fingerprint
  );
  const previousKeys = new Set((previousSnapshot?.channels || []).map(Core.channelKey));
  const currentKeys = new Set(channels.map(Core.channelKey));
  const changes = previousSnapshot ? {
    added: channels.filter((channel) => !previousKeys.has(Core.channelKey(channel))),
    removed: previousSnapshot.channels.filter((channel) => !currentKeys.has(Core.channelKey(channel)))
  } : null;
  const library = {
    id: uid("library"),
    name: `YouTube scan · ${new Date().toLocaleDateString()}`,
    source: "youtube-scan",
    createdAt,
    account,
    channels
  };
  const backup = {
    id: uid("backup"),
    name: `${account?.name || account?.handle || "YouTube"} snapshot · ${new Date().toLocaleString()}`,
    source: "youtube-scan",
    createdAt,
    account,
    changes,
    channels
  };

  job.status = "complete";
  job.count = channels.length;
  job.updatedAt = createdAt;
  job.tabId = sender.tab?.id || job.tabId;
  await ext.storage.local.set({
    library,
    backups: [backup, ...state.backups],
    exportJob: job,
    transferPlan: null
  });
  await setBadge(channels.length > 999 ? "999+" : String(channels.length), "#25A18E");

  if (state.settings.closeWorkTab && job.tabId) {
    setTimeout(() => ext.tabs.remove(job.tabId).catch(() => undefined), 600);
  }
}

async function failExport(message) {
  const state = await getState();
  const job = state.exportJob;
  if (!job || job.id !== message.jobId) return;
  job.status = "failed";
  job.error = message.error || "The YouTube subscription scan failed.";
  job.updatedAt = nowIso();
  await ext.storage.local.set({ exportJob: job });
  await setBadge("!", "#D45B45");
}

async function startPreflight() {
  const state = await getState();
  if (!state.library?.channels?.length) throw new Error("Choose source subscriptions before running a preflight.");
  if (["running", "paused"].includes(state.importJob?.status)) throw new Error("Finish or cancel the current transfer first.");
  if (["launching", "running"].includes(state.exportJob?.status)) throw new Error("Wait for the source scan to finish first.");
  const destinationAccount = await verifyDestinationAccount();
  const job = {
    id: uid("preflight"),
    status: "launching",
    count: 0,
    sourceCount: state.library.channels.length,
    destinationAccount,
    startedAt: nowIso(),
    updatedAt: nowIso(),
    tabId: null,
    error: null
  };
  await ext.storage.local.set({ preflightJob: job, transferPlan: null });
  await setBadge("…", "#7A5AF8");
  const tab = await ext.tabs.create({ url: "https://www.youtube.com/feed/channels", active: false });
  job.tabId = tab.id;
  await ext.storage.local.set({ preflightJob: job });
  if (tab.status === "complete") await beginPreflightInTab(job, tab.id);
  return job;
}

async function beginPreflightInTab(job, tabId) {
  if (!job || job.status !== "launching") return;
  job.status = "running";
  job.updatedAt = nowIso();
  await ext.storage.local.set({ preflightJob: job });
  try {
    await sendYouTubeMessage(tabId, { type: "START_EXPORT", jobId: job.id, mode: "preflight" });
  } catch (error) {
    job.status = "failed";
    job.error = await youtubeConnectionError("Subflow could not connect to the destination YouTube tab. Reload YouTube and try again.", error);
    job.updatedAt = nowIso();
    await ext.storage.local.set({ preflightJob: job });
    await setBadge("!", "#D45B45");
  }
}

async function finishPreflight(message, sender) {
  const state = await getState();
  const job = state.preflightJob;
  if (!job || job.id !== message.jobId || !["launching", "running"].includes(job.status)) return;
  const scannedAccount = message.account || message.page?.account || null;
  if (job.destinationAccount?.avatarFingerprint && scannedAccount?.avatarFingerprint &&
      job.destinationAccount.avatarFingerprint !== scannedAccount.avatarFingerprint) {
    return failPreflight({ jobId: job.id, error: "Account Guard detected a different account during the destination scan." });
  }

  const destinationChannels = Core.dedupeChannels(message.channels || []);
  const destinationKeys = new Set(destinationChannels.flatMap(channelAliases));
  const sourceChannels = state.library?.channels || [];
  const existsAtDestination = (channel) => channelAliases(channel).some((key) => destinationKeys.has(key));
  const missing = sourceChannels.filter((channel) => !existsAtDestination(channel));
  const already = sourceChannels.filter(existsAtDestination);
  const plan = {
    id: uid("plan"),
    createdAt: nowIso(),
    sourceLibraryId: state.library?.id,
    sourceAccount: state.library?.account || null,
    destinationAccount: job.destinationAccount,
    sourceTotal: sourceChannels.length,
    destinationTotal: destinationChannels.length,
    missing,
    already,
    counts: { ready: missing.length, already: already.length, unavailable: 0 }
  };
  job.status = "complete";
  job.count = destinationChannels.length;
  job.readyCount = missing.length;
  job.alreadyCount = already.length;
  job.updatedAt = nowIso();
  job.tabId = sender.tab?.id || job.tabId;
  await ext.storage.local.set({ preflightJob: job, transferPlan: plan });
  await setBadge("✓", "#25A18E");
  if (state.settings.closeWorkTab && job.tabId) {
    setTimeout(() => ext.tabs.remove(job.tabId).catch(() => undefined), 600);
  }
}

async function failPreflight(message) {
  const state = await getState();
  const job = state.preflightJob;
  if (!job || job.id !== message.jobId) return;
  job.status = "failed";
  job.error = message.error || "The destination preflight failed.";
  job.updatedAt = nowIso();
  await ext.storage.local.set({ preflightJob: job });
  await setBadge("!", "#D45B45");
}

function destinationUrl(channel, jobId, index) {
  const url = new URL(channel.channelUrl);
  url.searchParams.set("subflow_import", `${jobId}.${index}`);
  return url.toString();
}

async function startImport(channels, settingsInput) {
  const state = await getState();
  if (["running", "paused"].includes(state.importJob?.status)) {
    throw new Error("A transfer is already in progress.");
  }
  if (["launching", "running"].includes(state.exportJob?.status) || ["launching", "running"].includes(state.preflightJob?.status)) {
    throw new Error("Wait for the subscription analysis to finish before transferring.");
  }

  if (!state.destinationAccount?.fingerprint) {
    throw new Error("Account Guard must verify the destination account before transferring.");
  }
  if (!state.transferPlan || state.transferPlan.sourceLibraryId !== state.library?.id ||
      state.transferPlan.destinationAccount?.fingerprint !== state.destinationAccount.fingerprint) {
    throw new Error("Run the destination preflight before starting this transfer.");
  }
  const requested = Core.dedupeChannels(channels?.length ? channels : state.transferPlan.missing);
  const readyAliases = new Set(state.transferPlan.missing.flatMap(channelAliases));
  const normalized = requested.filter((channel) => channelAliases(channel).some((key) => readyAliases.has(key)));
  if (!normalized.length) throw new Error("There are no missing channels to transfer. The destination is already up to date.");
  const settings = sanitizeSettings(settingsInput || state.settings);

  const job = {
    id: uid("import"),
    status: "running",
    phase: "starting",
    mode: "transfer",
    index: 0,
    total: normalized.length,
    channels: normalized,
    currentChannel: normalized[0],
    sourceAccount: state.library?.account || null,
    destinationAccount: state.destinationAccount,
    transferPlanId: state.transferPlan.id,
    stats: { subscribed: 0, skipped: 0, failed: 0, verified: 0 },
    addedChannels: [],
    skippedChannels: [],
    failures: [],
    health: { state: "healthy", consecutiveFailures: 0, effectiveDelayMs: settings.delayMs, message: "Transfer is healthy" },
    settings,
    tabId: null,
    startedAt: nowIso(),
    updatedAt: nowIso(),
    completedAt: null,
    error: null,
    lastError: null,
    blockedFailure: null
  };

  const tab = await ext.tabs.create({ url: "about:blank", active: false });
  job.tabId = tab.id;
  await ext.storage.local.set({ importJob: job, settings });
  await setBadge(`0/${job.total}`, "#FF6B4A");
  await navigateToCurrent(job);
  return job;
}

async function startRollback(receiptId) {
  const state = await getState();
  if (["running", "paused"].includes(state.importJob?.status)) throw new Error("Finish or cancel the current job first.");
  const receipt = state.receipts.find((item) => item.id === receiptId);
  if (!receipt) throw new Error("The original transfer receipt could not be found.");
  const channels = Core.dedupeChannels(receipt.addedChannels || []);
  if (!channels.length) throw new Error("This receipt has no subscriptions that can be rolled back.");
  const detected = await detectYouTubeAccount();
  const destinationAccount = { ...detected.account, verifiedAt: nowIso(), tabId: detected.tab.id };
  const expected = receipt.destinationAccount;
  const wrongAccount = (expected?.avatarFingerprint && destinationAccount.avatarFingerprint &&
    expected.avatarFingerprint !== destinationAccount.avatarFingerprint) ||
    (expected?.fingerprint && destinationAccount.fingerprint && expected.fingerprint !== destinationAccount.fingerprint);
  if (wrongAccount) throw new Error(`Account Guard: switch back to ${expected.name || expected.handle || "the original destination account"} before rolling back.`);

  const settings = sanitizeSettings({ ...state.settings, preset: "safe", delayMs: Math.max(3000, state.settings.delayMs) });
  const job = {
    id: uid("rollback"),
    status: "running",
    phase: "starting",
    mode: "rollback",
    index: 0,
    total: channels.length,
    channels,
    currentChannel: channels[0],
    sourceAccount: receipt.sourceAccount,
    destinationAccount,
    originalReceiptId: receipt.id,
    stats: { subscribed: 0, skipped: 0, failed: 0, verified: 0 },
    addedChannels: [],
    skippedChannels: [],
    failures: [],
    health: { state: "healthy", consecutiveFailures: 0, effectiveDelayMs: settings.delayMs, message: "Rollback is healthy" },
    settings,
    tabId: null,
    startedAt: nowIso(),
    updatedAt: nowIso(),
    completedAt: null,
    error: null,
    lastError: null,
    blockedFailure: null
  };
  const tab = await ext.tabs.create({ url: "about:blank", active: false });
  job.tabId = tab.id;
  await ext.storage.local.set({ importJob: job });
  await setBadge(`0/${job.total}`, "#D45B45");
  await navigateToCurrent(job);
  return job;
}

async function ensureImportTab(job) {
  if (job.tabId) {
    try {
      return await ext.tabs.get(job.tabId);
    } catch (_) {
      // The user closed the worker tab; recreate it and continue safely.
    }
  }
  const tab = await ext.tabs.create({ url: "about:blank", active: false });
  job.tabId = tab.id;
  return tab;
}

async function navigateToCurrent(jobInput) {
  const state = await getState();
  const job = state.importJob;
  if (!job || (jobInput && job.id !== jobInput.id) || job.status !== "running") return;
  if (job.index >= job.total) return completeImport(job);

  const tab = await ensureImportTab(job);
  job.phase = "navigating";
  job.currentChannel = job.channels[job.index];
  job.updatedAt = nowIso();
  await ext.storage.local.set({ importJob: job });
  await ext.alarms.create(WATCHDOG_ALARM, { when: Date.now() + 45000 });
  await ext.tabs.update(tab.id, {
    url: destinationUrl(job.currentChannel, job.id, job.index),
    active: false
  });
}

function waitAfterChannel(job) {
  const completed = job.index + 1;
  const batchPause = completed < job.total && completed % job.settings.batchSize === 0
    ? job.settings.batchPauseMs
    : 0;
  return (job.health?.effectiveDelayMs || job.settings.delayMs) + batchPause;
}

async function dispatchCurrentChannel(job, tabId) {
  if (!job || job.status !== "running" || job.phase !== "navigating") return;
  job.phase = "processing";
  job.updatedAt = nowIso();
  await ext.storage.local.set({ importJob: job });
  try {
    await sendYouTubeMessage(tabId, {
      type: "PROCESS_CHANNEL",
      jobId: job.id,
      index: job.index,
      channel: job.currentChannel,
      action: job.mode === "rollback" ? "unsubscribe" : "subscribe",
      expectedAccount: job.destinationAccount,
      waitAfterMs: waitAfterChannel(job)
    });
    await ext.alarms.create(WATCHDOG_ALARM, {
      when: Date.now() + Math.max(45000, waitAfterChannel(job) + 30000)
    });
  } catch (_) {
    // document_idle can trail tabs.onUpdated by a few milliseconds.
    job.phase = "navigating";
    job.updatedAt = nowIso();
    await ext.storage.local.set({ importJob: job });
    setTimeout(async () => {
      const fresh = (await getState()).importJob;
      if (fresh?.id === job.id && fresh.status === "running" && fresh.phase === "navigating") {
        dispatchCurrentChannel(fresh, tabId).catch(() => undefined);
      }
    }, 700);
  }
}

async function handleChannelResult(message, sender) {
  const state = await getState();
  const job = state.importJob;
  if (!job || job.id !== message.jobId || job.index !== message.index || sender.tab?.id !== job.tabId) return;
  if (!["running", "paused"].includes(job.status)) return;

  // Migrate in-flight jobs created by an older Subflow version.
  job.stats = { subscribed: 0, skipped: 0, failed: 0, verified: 0, ...(job.stats || {}) };
  job.addedChannels ||= [];
  job.skippedChannels ||= [];
  job.failures ||= [];
  job.health ||= { state: "healthy", consecutiveFailures: 0, effectiveDelayMs: job.settings?.delayMs || 2500, message: "Transfer is healthy" };

  const failureMessage = message.error || "Subscription failed.";
  const needsUserAction = message.status === "failed" && /signed out|sign in|bot check|unusual traffic|Account Guard/i.test(failureMessage);
  if (needsUserAction) {
    // Do not burn through the whole queue when YouTube needs authentication or
    // a human check. Pause on the same channel and bring the work tab forward.
    job.status = "paused";
    job.phase = "blocked";
    job.error = failureMessage;
    job.lastError = failureMessage;
    job.blockedFailure = {
      channel: job.channels[job.index],
      error: failureMessage,
      at: nowIso(),
      pageUrl: message.pageUrl || null,
      pageTitle: message.pageTitle || null,
      diagnostic: message.diagnostic || null,
      blocked: true
    };
    job.updatedAt = nowIso();
    await ext.alarms.clear(WATCHDOG_ALARM);
    await ext.storage.local.set({ importJob: job });
    await setBadge("!", "#D45B45");
    await ext.tabs.update(job.tabId, { active: true }).catch(() => undefined);
    if (sender.tab?.windowId) await ext.windows.update(sender.tab.windowId, { focused: true }).catch(() => undefined);
    return;
  }

  job.error = null;
  if (message.status === "success") {
    job.stats.subscribed += 1;
    if (message.verified) job.stats.verified += 1;
    job.addedChannels.push(job.channels[job.index]);
    job.health.consecutiveFailures = 0;
    job.health.effectiveDelayMs = Math.max(job.settings.delayMs, Math.round(job.health.effectiveDelayMs * 0.85));
    job.health.state = "healthy";
    job.health.message = "Every recent change was verified";
  } else if (message.status === "skipped") {
    job.stats.skipped += 1;
    if (message.verified) job.stats.verified += 1;
    job.skippedChannels.push(job.channels[job.index]);
    job.health.consecutiveFailures = 0;
  } else {
    job.stats.failed += 1;
    job.lastError = failureMessage;
    job.health.consecutiveFailures += 1;
    job.health.effectiveDelayMs = Math.min(30000, Math.max(job.settings.delayMs, job.health.effectiveDelayMs * 2));
    job.health.state = "slowing";
    job.health.message = `Adaptive pacing slowed to ${Math.round(job.health.effectiveDelayMs / 100) / 10}s after a failure`;
    job.failures.push({
      channel: job.channels[job.index],
      error: failureMessage,
      at: nowIso(),
      pageUrl: message.pageUrl || null,
      pageTitle: message.pageTitle || null,
      diagnostic: message.diagnostic || null
    });
  }

  job.index += 1;
  job.currentChannel = job.channels[job.index] || null;
  job.updatedAt = nowIso();
  await ext.alarms.clear(WATCHDOG_ALARM);

  const circuitBreak = message.status === "failed" && job.health.consecutiveFailures >= 3 &&
    /verify|confirm|subscribe button|rate|timed out/i.test(failureMessage);
  if (circuitBreak && job.index < job.total) {
    job.status = "paused";
    job.phase = "paused";
    job.error = "Safety pause: three consecutive channels failed. Subflow stopped before YouTube could rate-limit the account. Resume later or switch to Safe mode.";
    job.health.state = "paused";
    job.health.message = job.error;
    await ext.storage.local.set({ importJob: job });
    await setBadge("!", "#D45B45");
    return;
  }

  if (job.index >= job.total) {
    await ext.storage.local.set({ importJob: job });
    await completeImport(job);
    return;
  }

  if (job.status === "paused") {
    job.phase = "paused";
    await ext.storage.local.set({ importJob: job });
    await setBadge("Ⅱ", "#E3A72F");
    return;
  }

  job.phase = "transitioning";
  await ext.storage.local.set({ importJob: job });
  await setBadge(`${job.index}/${job.total}`, "#FF6B4A");
  await navigateToCurrent(job);
}

async function completeImport(jobInput) {
  const state = await getState();
  const job = state.importJob;
  if (!job || job.id !== jobInput.id || job.status === "complete") return;

  job.status = "complete";
  job.phase = "complete";
  job.completedAt = nowIso();
  job.updatedAt = job.completedAt;
  const isRollback = job.mode === "rollback";
  const receipt = {
    id: uid("receipt"),
    version: "1.0",
    type: isRollback ? "verified-rollback-receipt" : "verified-transfer-receipt",
    startedAt: job.startedAt,
    completedAt: job.completedAt,
    sourceAccount: job.sourceAccount,
    destinationAccount: job.destinationAccount,
    transferPlanId: job.transferPlanId,
    total: job.total,
    stats: job.stats,
    verificationRate: job.total ? Math.round((job.stats.verified / job.total) * 1000) / 10 : 100,
    addedChannels: isRollback ? [] : job.addedChannels,
    removedChannels: isRollback ? job.addedChannels : [],
    skippedChannels: job.skippedChannels,
    originalReceiptId: job.originalReceiptId || null,
    failures: job.failures
  };
  const historyEntry = {
    id: receipt.id,
    type: isRollback ? "rollback" : "import",
    startedAt: job.startedAt,
    completedAt: job.completedAt,
    total: job.total,
    stats: job.stats,
    verificationRate: receipt.verificationRate,
    destinationAccount: job.destinationAccount,
    failures: job.failures,
    receiptId: receipt.id
  };
  job.receiptId = receipt.id;
  const remainingPlan = !isRollback && state.transferPlan?.id === job.transferPlanId ? {
    ...state.transferPlan,
    id: uid("plan"),
    createdAt: nowIso(),
    missing: job.failures.map((failure) => failure.channel),
    counts: {
      ...state.transferPlan.counts,
      ready: job.failures.length,
      already: state.transferPlan.counts.already + job.addedChannels.length + job.skippedChannels.length
    }
  } : state.transferPlan;
  await ext.storage.local.set({
    importJob: job,
    transferPlan: remainingPlan,
    receipts: [receipt, ...state.receipts],
    history: [historyEntry, ...state.history]
  });
  await ext.alarms.clear(WATCHDOG_ALARM);
  await ext.alarms.clear(NEXT_ALARM);
  await setBadge("✓", "#25A18E");

  if (job.settings.closeWorkTab && job.tabId) {
    setTimeout(() => ext.tabs.remove(job.tabId).catch(() => undefined), 800);
  }
}

async function pauseImport() {
  const state = await getState();
  const job = state.importJob;
  if (!job || job.status !== "running") throw new Error("There is no running transfer to pause.");
  job.status = "paused";
  if (["starting", "transitioning", "navigating"].includes(job.phase)) job.phase = "paused";
  job.updatedAt = nowIso();
  await ext.storage.local.set({ importJob: job });
  await setBadge("Ⅱ", "#E3A72F");
  return job;
}

async function resumeImport() {
  const state = await getState();
  const job = state.importJob;
  if (!job || job.status !== "paused") throw new Error("There is no paused transfer to resume.");
  job.status = "running";
  job.phase = "transitioning";
  job.error = null;
  job.blockedFailure = null;
  if (job.health) {
    job.health.consecutiveFailures = 0;
    job.health.state = "recovering";
    job.health.message = "Resumed with conservative pacing";
  }
  job.updatedAt = nowIso();
  await ext.storage.local.set({ importJob: job });
  await setBadge(`${job.index}/${job.total}`, "#FF6B4A");
  await navigateToCurrent(job);
  return job;
}

async function cancelImport() {
  const state = await getState();
  const job = state.importJob;
  if (!job || !["running", "paused"].includes(job.status)) return job;
  job.status = "cancelled";
  job.phase = "cancelled";
  job.updatedAt = nowIso();
  job.completedAt = job.updatedAt;
  await ext.storage.local.set({ importJob: job });
  await ext.alarms.clear(WATCHDOG_ALARM);
  await ext.alarms.clear(NEXT_ALARM);
  await setBadge("");
  if (job.settings.closeWorkTab && job.tabId) await ext.tabs.remove(job.tabId).catch(() => undefined);
  return job;
}

async function recoverJobs() {
  const state = await getState();
  const job = state.importJob;
  if (job?.status === "running") {
    job.phase = "transitioning";
    job.updatedAt = nowIso();
    await ext.storage.local.set({ importJob: job });
    await navigateToCurrent(job);
  }
  const exportJob = state.exportJob;
  if (["launching", "running"].includes(exportJob?.status) && exportJob.tabId) {
    exportJob.status = "launching";
    await ext.storage.local.set({ exportJob });
    await ext.tabs.reload(exportJob.tabId).catch(() => undefined);
  }
  const preflightJob = state.preflightJob;
  if (["launching", "running"].includes(preflightJob?.status) && preflightJob.tabId) {
    preflightJob.status = "launching";
    await ext.storage.local.set({ preflightJob });
    await ext.tabs.reload(preflightJob.tabId).catch(() => undefined);
  }
}

ext.action.onClicked.addListener(() => openDashboard());

ext.runtime.onInstalled.addListener(async (details) => {
  const stored = await ext.storage.local.get("settings");
  if (!stored.settings) await ext.storage.local.set({ settings: DEFAULT_SETTINGS });
  await setBadge("");
  if (details.reason === "install") await openDashboard();
});

ext.runtime.onStartup.addListener(() => recoverJobs());

ext.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status !== "complete" || !tab.url?.includes("youtube.com")) return;
  const state = await getState();
  if (state.exportJob?.tabId === tabId && state.exportJob.status === "launching" && tab.url.includes("/feed/channels")) {
    await beginExportInTab(state.exportJob, tabId);
    return;
  }
  if (state.preflightJob?.tabId === tabId && state.preflightJob.status === "launching" && tab.url.includes("/feed/channels")) {
    await beginPreflightInTab(state.preflightJob, tabId);
    return;
  }
  if (state.importJob?.tabId === tabId && state.importJob.status === "running" && state.importJob.phase === "navigating") {
    await dispatchCurrentChannel(state.importJob, tabId);
  }
});

ext.tabs.onRemoved.addListener(async (tabId) => {
  const state = await getState();
  if (state.exportJob?.tabId === tabId && ["launching", "running"].includes(state.exportJob.status)) {
    state.exportJob.status = "failed";
    state.exportJob.error = "The YouTube scan tab was closed before the scan finished.";
    state.exportJob.updatedAt = nowIso();
    await ext.storage.local.set({ exportJob: state.exportJob });
    await setBadge("!", "#D45B45");
  }
  if (state.preflightJob?.tabId === tabId && ["launching", "running"].includes(state.preflightJob.status)) {
    state.preflightJob.status = "failed";
    state.preflightJob.error = "The destination preflight tab was closed before analysis finished.";
    state.preflightJob.updatedAt = nowIso();
    await ext.storage.local.set({ preflightJob: state.preflightJob });
    await setBadge("!", "#D45B45");
  }
  if (state.importJob?.tabId === tabId && ["running", "paused"].includes(state.importJob.status)) {
    state.importJob.tabId = null;
    state.importJob.phase = state.importJob.status === "paused" ? "paused" : "transitioning";
    state.importJob.updatedAt = nowIso();
    await ext.storage.local.set({ importJob: state.importJob });
    if (state.importJob.status === "running") await navigateToCurrent(state.importJob);
  }
});

ext.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === NEXT_ALARM) {
    const job = (await getState()).importJob;
    if (job?.status === "running") await navigateToCurrent(job);
  }
  if (alarm.name === WATCHDOG_ALARM) {
    const job = (await getState()).importJob;
    if (job?.status === "running" && ["processing", "navigating"].includes(job.phase)) {
      job.phase = "transitioning";
      job.updatedAt = nowIso();
      await ext.storage.local.set({ importJob: job });
      await navigateToCurrent(job);
    }
  }
});

ext.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    switch (message?.type) {
      case "GET_STATE":
        return { ok: true, state: await getState() };
      case "OPEN_DASHBOARD":
        return { ok: true, tab: await openDashboard(message.view || "") };
      case "OPEN_YOUTUBE":
        return { ok: true, tab: await ext.tabs.create({ url: message.url || "https://www.youtube.com/", active: true }) };
      case "VERIFY_DESTINATION_ACCOUNT":
        return { ok: true, account: await verifyDestinationAccount() };
      case "START_EXPORT":
        return { ok: true, job: await startExport() };
      case "START_PREFLIGHT":
        return { ok: true, job: await startPreflight() };
      case "EXPORT_PROGRESS": {
        const state = await getState();
        if (state.exportJob?.id === message.jobId && state.exportJob.status === "running") {
          state.exportJob.count = Number(message.count) || 0;
          state.exportJob.updatedAt = nowIso();
          await ext.storage.local.set({ exportJob: state.exportJob });
          await setBadge(state.exportJob.count > 999 ? "999+" : String(state.exportJob.count), "#377DFF");
        }
        return { ok: true };
      }
      case "EXPORT_DONE":
        await finishExport(message, sender);
        return { ok: true };
      case "EXPORT_FAILED":
        await failExport(message);
        return { ok: true };
      case "PREFLIGHT_PROGRESS": {
        const state = await getState();
        if (state.preflightJob?.id === message.jobId && state.preflightJob.status === "running") {
          state.preflightJob.count = Number(message.count) || 0;
          state.preflightJob.updatedAt = nowIso();
          await ext.storage.local.set({ preflightJob: state.preflightJob });
          await setBadge(state.preflightJob.count > 999 ? "999+" : String(state.preflightJob.count), "#7A5AF8");
        }
        return { ok: true };
      }
      case "PREFLIGHT_DONE":
        await finishPreflight(message, sender);
        return { ok: true };
      case "PREFLIGHT_FAILED":
        await failPreflight(message);
        return { ok: true };
      case "GET_RECEIPT": {
        const state = await getState();
        const receipt = state.receipts.find((item) => item.id === message.id);
        if (!receipt) throw new Error("That transfer receipt could not be found.");
        return { ok: true, receipt };
      }
      case "SAVE_LIBRARY": {
        const channels = Core.dedupeChannels(message.channels || []);
        const library = {
          id: uid("library"),
          name: message.name || "Imported subscriptions",
          source: message.source || "file",
          createdAt: nowIso(),
          channels
        };
        await ext.storage.local.set({ library, transferPlan: null });
        return { ok: true, library };
      }
      case "CLEAR_LIBRARY":
        await ext.storage.local.remove(["library", "transferPlan"]);
        return { ok: true };
      case "SAVE_BACKUP": {
        const state = await getState();
        const channels = Core.dedupeChannels(message.channels || state.library?.channels || []);
        if (!channels.length) throw new Error("There are no subscriptions to save.");
        const backup = { id: uid("backup"), name: message.name || "Subscription backup", source: "manual", createdAt: nowIso(), channels };
        await ext.storage.local.set({ backups: [backup, ...state.backups] });
        return { ok: true, backup };
      }
      case "DELETE_BACKUP": {
        const state = await getState();
        await ext.storage.local.set({ backups: state.backups.filter((item) => item.id !== message.id) });
        return { ok: true };
      }
      case "RESTORE_BACKUP": {
        const state = await getState();
        const backup = state.backups.find((item) => item.id === message.id);
        if (!backup) throw new Error("That backup could not be found.");
        const library = { ...backup, id: uid("library"), source: "backup" };
        await ext.storage.local.set({ library, transferPlan: null });
        return { ok: true, library };
      }
      case "UPDATE_SETTINGS": {
        const settings = sanitizeSettings(message.settings);
        await ext.storage.local.set({ settings });
        return { ok: true, settings };
      }
      case "START_IMPORT":
        return { ok: true, job: await startImport(message.channels, message.settings) };
      case "START_ROLLBACK":
        return { ok: true, job: await startRollback(message.receiptId) };
      case "PAUSE_IMPORT":
        return { ok: true, job: await pauseImport() };
      case "RESUME_IMPORT":
        return { ok: true, job: await resumeImport() };
      case "CANCEL_IMPORT":
        return { ok: true, job: await cancelImport() };
      case "CHANNEL_RESULT":
        await handleChannelResult(message, sender);
        return { ok: true };
      case "CLEAR_HISTORY":
        await ext.storage.local.set({ history: [], receipts: [] });
        return { ok: true };
      default:
        return { ok: false, error: "Unknown request." };
    }
  })()
    .then(sendResponse)
    .catch((error) => sendResponse({ ok: false, error: error?.message || "Subflow encountered an unexpected error." }));
  return true;
});
