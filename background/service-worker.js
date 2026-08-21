"use strict";

importScripts("../shared/core.js");

const Core = self.SubflowCore;
const DASHBOARD_URL = chrome.runtime.getURL("dashboard/index.html");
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

function uid(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

async function getState() {
  const data = await chrome.storage.local.get([
    "library",
    "backups",
    "history",
    "settings",
    "exportJob",
    "importJob"
  ]);
  return {
    library: data.library || null,
    backups: data.backups || [],
    history: data.history || [],
    settings: { ...DEFAULT_SETTINGS, ...(data.settings || {}) },
    exportJob: data.exportJob || null,
    importJob: data.importJob || null
  };
}

async function setBadge(text = "", color = "#25A18E") {
  await chrome.action.setBadgeBackgroundColor({ color });
  await chrome.action.setBadgeText({ text: String(text) });
}

async function openDashboard(view = "") {
  const targetUrl = view ? `${DASHBOARD_URL}#${view}` : DASHBOARD_URL;
  const tabs = await chrome.tabs.query({ url: `${DASHBOARD_URL}*` });
  if (tabs[0]) {
    const tab = await chrome.tabs.update(tabs[0].id, { url: targetUrl, active: true });
    if (tabs[0].windowId) await chrome.windows.update(tabs[0].windowId, { focused: true });
    return tab;
  }
  return chrome.tabs.create({ url: targetUrl, active: true });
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

  const job = {
    id: uid("export"),
    status: "launching",
    count: 0,
    startedAt: nowIso(),
    updatedAt: nowIso(),
    tabId: null,
    error: null
  };
  await chrome.storage.local.set({ exportJob: job });
  await setBadge("…", "#377DFF");

  const tab = await chrome.tabs.create({
    url: "https://www.youtube.com/feed/channels",
    active: false
  });
  job.tabId = tab.id;
  job.updatedAt = nowIso();
  await chrome.storage.local.set({ exportJob: job });
  if (tab.status === "complete") await beginExportInTab(job, tab.id);
  return job;
}

async function beginExportInTab(job, tabId) {
  if (!job || job.status !== "launching") return;
  job.status = "running";
  job.updatedAt = nowIso();
  await chrome.storage.local.set({ exportJob: job });
  try {
    await chrome.tabs.sendMessage(tabId, { type: "START_EXPORT", jobId: job.id });
  } catch (error) {
    job.status = "failed";
    job.error = "Subflow could not connect to YouTube. Reload the extension and try again.";
    job.updatedAt = nowIso();
    await chrome.storage.local.set({ exportJob: job });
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
    await chrome.storage.local.set({ exportJob: job });
    await setBadge("!", "#D45B45");
    return;
  }

  const createdAt = nowIso();
  const library = {
    id: uid("library"),
    name: `YouTube scan · ${new Date().toLocaleDateString()}`,
    source: "youtube-scan",
    createdAt,
    channels
  };
  const backup = {
    id: uid("backup"),
    name: `YouTube backup · ${new Date().toLocaleString()}`,
    source: "youtube-scan",
    createdAt,
    channels
  };

  job.status = "complete";
  job.count = channels.length;
  job.updatedAt = createdAt;
  job.tabId = sender.tab?.id || job.tabId;
  await chrome.storage.local.set({
    library,
    backups: [backup, ...state.backups],
    exportJob: job
  });
  await setBadge(channels.length > 999 ? "999+" : String(channels.length), "#25A18E");

  if (state.settings.closeWorkTab && job.tabId) {
    setTimeout(() => chrome.tabs.remove(job.tabId).catch(() => undefined), 600);
  }
}

async function failExport(message) {
  const state = await getState();
  const job = state.exportJob;
  if (!job || job.id !== message.jobId) return;
  job.status = "failed";
  job.error = message.error || "The YouTube subscription scan failed.";
  job.updatedAt = nowIso();
  await chrome.storage.local.set({ exportJob: job });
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
  if (["launching", "running"].includes(state.exportJob?.status)) {
    throw new Error("Wait for the subscription scan to finish before transferring.");
  }

  const normalized = Core.dedupeChannels(channels || []);
  if (!normalized.length) throw new Error("Select at least one channel to transfer.");
  const settings = sanitizeSettings(settingsInput || state.settings);

  const job = {
    id: uid("import"),
    status: "running",
    phase: "starting",
    index: 0,
    total: normalized.length,
    channels: normalized,
    currentChannel: normalized[0],
    stats: { subscribed: 0, skipped: 0, failed: 0 },
    failures: [],
    settings,
    tabId: null,
    startedAt: nowIso(),
    updatedAt: nowIso(),
    completedAt: null,
    error: null,
    lastError: null,
    blockedFailure: null
  };

  const tab = await chrome.tabs.create({ url: "about:blank", active: false });
  job.tabId = tab.id;
  await chrome.storage.local.set({ importJob: job, settings });
  await setBadge(`0/${job.total}`, "#FF6B4A");
  await navigateToCurrent(job);
  return job;
}

async function ensureImportTab(job) {
  if (job.tabId) {
    try {
      return await chrome.tabs.get(job.tabId);
    } catch (_) {
      // The user closed the worker tab; recreate it and continue safely.
    }
  }
  const tab = await chrome.tabs.create({ url: "about:blank", active: false });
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
  await chrome.storage.local.set({ importJob: job });
  await chrome.alarms.create(WATCHDOG_ALARM, { when: Date.now() + 45000 });
  await chrome.tabs.update(tab.id, {
    url: destinationUrl(job.currentChannel, job.id, job.index),
    active: false
  });
}

function waitAfterChannel(job) {
  const completed = job.index + 1;
  const batchPause = completed < job.total && completed % job.settings.batchSize === 0
    ? job.settings.batchPauseMs
    : 0;
  return job.settings.delayMs + batchPause;
}

async function dispatchCurrentChannel(job, tabId) {
  if (!job || job.status !== "running" || job.phase !== "navigating") return;
  job.phase = "processing";
  job.updatedAt = nowIso();
  await chrome.storage.local.set({ importJob: job });
  try {
    await chrome.tabs.sendMessage(tabId, {
      type: "PROCESS_CHANNEL",
      jobId: job.id,
      index: job.index,
      channel: job.currentChannel,
      waitAfterMs: waitAfterChannel(job)
    });
    await chrome.alarms.create(WATCHDOG_ALARM, {
      when: Date.now() + Math.max(45000, waitAfterChannel(job) + 30000)
    });
  } catch (_) {
    // document_idle can trail tabs.onUpdated by a few milliseconds.
    job.phase = "navigating";
    job.updatedAt = nowIso();
    await chrome.storage.local.set({ importJob: job });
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

  const failureMessage = message.error || "Subscription failed.";
  const needsUserAction = message.status === "failed" && /signed out|sign in|bot check|unusual traffic/i.test(failureMessage);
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
    await chrome.alarms.clear(WATCHDOG_ALARM);
    await chrome.storage.local.set({ importJob: job });
    await setBadge("!", "#D45B45");
    await chrome.tabs.update(job.tabId, { active: true }).catch(() => undefined);
    if (sender.tab?.windowId) await chrome.windows.update(sender.tab.windowId, { focused: true }).catch(() => undefined);
    return;
  }

  job.error = null;
  if (message.status === "success") {
    job.stats.subscribed += 1;
  } else if (message.status === "skipped") {
    job.stats.skipped += 1;
  } else {
    job.stats.failed += 1;
    job.lastError = failureMessage;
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
  await chrome.alarms.clear(WATCHDOG_ALARM);

  if (job.index >= job.total) {
    await chrome.storage.local.set({ importJob: job });
    await completeImport(job);
    return;
  }

  if (job.status === "paused") {
    job.phase = "paused";
    await chrome.storage.local.set({ importJob: job });
    await setBadge("Ⅱ", "#E3A72F");
    return;
  }

  job.phase = "transitioning";
  await chrome.storage.local.set({ importJob: job });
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
  const historyEntry = {
    id: uid("history"),
    type: "import",
    startedAt: job.startedAt,
    completedAt: job.completedAt,
    total: job.total,
    stats: job.stats,
    failures: job.failures
  };
  await chrome.storage.local.set({
    importJob: job,
    history: [historyEntry, ...state.history]
  });
  await chrome.alarms.clear(WATCHDOG_ALARM);
  await chrome.alarms.clear(NEXT_ALARM);
  await setBadge("✓", "#25A18E");

  if (job.settings.closeWorkTab && job.tabId) {
    setTimeout(() => chrome.tabs.remove(job.tabId).catch(() => undefined), 800);
  }
}

async function pauseImport() {
  const state = await getState();
  const job = state.importJob;
  if (!job || job.status !== "running") throw new Error("There is no running transfer to pause.");
  job.status = "paused";
  if (["starting", "transitioning", "navigating"].includes(job.phase)) job.phase = "paused";
  job.updatedAt = nowIso();
  await chrome.storage.local.set({ importJob: job });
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
  job.updatedAt = nowIso();
  await chrome.storage.local.set({ importJob: job });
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
  await chrome.storage.local.set({ importJob: job });
  await chrome.alarms.clear(WATCHDOG_ALARM);
  await chrome.alarms.clear(NEXT_ALARM);
  await setBadge("");
  if (job.settings.closeWorkTab && job.tabId) await chrome.tabs.remove(job.tabId).catch(() => undefined);
  return job;
}

async function recoverJobs() {
  const state = await getState();
  const job = state.importJob;
  if (job?.status === "running") {
    job.phase = "transitioning";
    job.updatedAt = nowIso();
    await chrome.storage.local.set({ importJob: job });
    await navigateToCurrent(job);
  }
  const exportJob = state.exportJob;
  if (["launching", "running"].includes(exportJob?.status) && exportJob.tabId) {
    exportJob.status = "launching";
    await chrome.storage.local.set({ exportJob });
    await chrome.tabs.reload(exportJob.tabId).catch(() => undefined);
  }
}

chrome.action.onClicked.addListener(() => openDashboard());

chrome.runtime.onInstalled.addListener(async (details) => {
  const stored = await chrome.storage.local.get("settings");
  if (!stored.settings) await chrome.storage.local.set({ settings: DEFAULT_SETTINGS });
  await setBadge("");
  if (details.reason === "install") await openDashboard();
});

chrome.runtime.onStartup.addListener(() => recoverJobs());

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status !== "complete" || !tab.url?.includes("youtube.com")) return;
  const state = await getState();
  if (state.exportJob?.tabId === tabId && state.exportJob.status === "launching" && tab.url.includes("/feed/channels")) {
    await beginExportInTab(state.exportJob, tabId);
    return;
  }
  if (state.importJob?.tabId === tabId && state.importJob.status === "running" && state.importJob.phase === "navigating") {
    await dispatchCurrentChannel(state.importJob, tabId);
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const state = await getState();
  if (state.exportJob?.tabId === tabId && ["launching", "running"].includes(state.exportJob.status)) {
    state.exportJob.status = "failed";
    state.exportJob.error = "The YouTube scan tab was closed before the scan finished.";
    state.exportJob.updatedAt = nowIso();
    await chrome.storage.local.set({ exportJob: state.exportJob });
    await setBadge("!", "#D45B45");
  }
  if (state.importJob?.tabId === tabId && ["running", "paused"].includes(state.importJob.status)) {
    state.importJob.tabId = null;
    state.importJob.phase = state.importJob.status === "paused" ? "paused" : "transitioning";
    state.importJob.updatedAt = nowIso();
    await chrome.storage.local.set({ importJob: state.importJob });
    if (state.importJob.status === "running") await navigateToCurrent(state.importJob);
  }
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === NEXT_ALARM) {
    const job = (await getState()).importJob;
    if (job?.status === "running") await navigateToCurrent(job);
  }
  if (alarm.name === WATCHDOG_ALARM) {
    const job = (await getState()).importJob;
    if (job?.status === "running" && ["processing", "navigating"].includes(job.phase)) {
      job.phase = "transitioning";
      job.updatedAt = nowIso();
      await chrome.storage.local.set({ importJob: job });
      await navigateToCurrent(job);
    }
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    switch (message?.type) {
      case "GET_STATE":
        return { ok: true, state: await getState() };
      case "OPEN_DASHBOARD":
        return { ok: true, tab: await openDashboard(message.view || "") };
      case "OPEN_YOUTUBE":
        return { ok: true, tab: await chrome.tabs.create({ url: message.url || "https://www.youtube.com/", active: true }) };
      case "START_EXPORT":
        return { ok: true, job: await startExport() };
      case "EXPORT_PROGRESS": {
        const state = await getState();
        if (state.exportJob?.id === message.jobId && state.exportJob.status === "running") {
          state.exportJob.count = Number(message.count) || 0;
          state.exportJob.updatedAt = nowIso();
          await chrome.storage.local.set({ exportJob: state.exportJob });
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
      case "SAVE_LIBRARY": {
        const channels = Core.dedupeChannels(message.channels || []);
        const library = {
          id: uid("library"),
          name: message.name || "Imported subscriptions",
          source: message.source || "file",
          createdAt: nowIso(),
          channels
        };
        await chrome.storage.local.set({ library });
        return { ok: true, library };
      }
      case "CLEAR_LIBRARY":
        await chrome.storage.local.remove("library");
        return { ok: true };
      case "SAVE_BACKUP": {
        const state = await getState();
        const channels = Core.dedupeChannels(message.channels || state.library?.channels || []);
        if (!channels.length) throw new Error("There are no subscriptions to save.");
        const backup = { id: uid("backup"), name: message.name || "Subscription backup", source: "manual", createdAt: nowIso(), channels };
        await chrome.storage.local.set({ backups: [backup, ...state.backups] });
        return { ok: true, backup };
      }
      case "DELETE_BACKUP": {
        const state = await getState();
        await chrome.storage.local.set({ backups: state.backups.filter((item) => item.id !== message.id) });
        return { ok: true };
      }
      case "RESTORE_BACKUP": {
        const state = await getState();
        const backup = state.backups.find((item) => item.id === message.id);
        if (!backup) throw new Error("That backup could not be found.");
        const library = { ...backup, id: uid("library"), source: "backup" };
        await chrome.storage.local.set({ library });
        return { ok: true, library };
      }
      case "UPDATE_SETTINGS": {
        const settings = sanitizeSettings(message.settings);
        await chrome.storage.local.set({ settings });
        return { ok: true, settings };
      }
      case "START_IMPORT":
        return { ok: true, job: await startImport(message.channels, message.settings) };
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
        await chrome.storage.local.set({ history: [] });
        return { ok: true };
      default:
        return { ok: false, error: "Unknown request." };
    }
  })()
    .then(sendResponse)
    .catch((error) => sendResponse({ ok: false, error: error?.message || "Subflow encountered an unexpected error." }));
  return true;
});
