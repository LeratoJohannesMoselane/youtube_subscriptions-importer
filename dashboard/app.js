(() => {
  "use strict";

  const ext = globalThis.browser || globalThis.chrome;
  const Core = globalThis.SubflowCore;
  const YOUTUBE_ORIGINS = ["https://www.youtube.com/*", "https://youtube.com/*"];
  const PAGE_SIZE = 50;
  const PRESETS = {
    safe: { preset: "safe", delayMs: 4000, batchSize: 20, batchPauseMs: 25000 },
    balanced: { preset: "balanced", delayMs: 2500, batchSize: 25, batchPauseMs: 15000 },
    fast: { preset: "fast", delayMs: 1200, batchSize: 35, batchPauseMs: 10000 }
  };

  let state = {
    library: null,
    backups: [],
    history: [],
    settings: { ...PRESETS.balanced, closeWorkTab: true },
    exportJob: null,
    preflightJob: null,
    importJob: null,
    destinationAccount: null,
    transferPlan: null,
    receipts: []
  };
  let selected = new Set();
  let currentLibraryId = null;
  let search = "";
  let page = 1;
  let pendingChannels = null;
  let settingsTimer = null;
  let youtubeAccess = null;

  const $ = (selector, parent = document) => parent.querySelector(selector);
  const $$ = (selector, parent = document) => [...parent.querySelectorAll(selector)];

  function configuredSupport() {
    const config = globalThis.SubflowSupport;
    if (!config?.url) return null;
    try {
      const url = new URL(config.url);
      return url.protocol === "https:" && ["ko-fi.com", "www.ko-fi.com"].includes(url.hostname) ? { ...config, url: url.toString() } : null;
    } catch (_) {
      return null;
    }
  }

  async function refreshYouTubeAccess() {
    try {
      youtubeAccess = await ext.permissions.contains({ origins: YOUTUBE_ORIGINS });
    } catch (_) {
      youtubeAccess = true;
    }
    renderYouTubePermission();
    return youtubeAccess;
  }

  function renderYouTubePermission() {
    $("#dashboard-youtube-permission").hidden = youtubeAccess !== false;
    $("#scan-youtube").disabled = youtubeAccess === false;
    $("#rescan").disabled = youtubeAccess === false;
    $("#verify-destination").disabled = youtubeAccess === false || activeWorkExists();
  }

  async function grantYouTubeAccess() {
    try {
      const granted = await ext.permissions.request({ origins: YOUTUBE_ORIGINS });
      youtubeAccess = Boolean(granted);
      renderYouTubePermission();
      if (!granted) return toast("YouTube access was not granted. Subflow cannot scan or transfer without it.", "error");
      const tabs = await ext.tabs.query({ url: YOUTUBE_ORIGINS });
      await Promise.all(tabs.map((tab) => ext.tabs.reload(tab.id).catch(() => undefined)));
      toast("YouTube access granted. Existing YouTube tabs were refreshed.", "success");
    } catch (error) {
      toast(`Could not request YouTube access: ${error.message}`, "error");
    }
  }

  async function request(type, payload = {}) {
    const response = await ext.runtime.sendMessage({ type, ...payload });
    if (!response?.ok) throw new Error(response?.error || "Subflow could not complete that request.");
    return response;
  }

  function channelKey(channel) {
    return Core.channelKey(channel);
  }

  function toast(message, kind = "") {
    const element = document.createElement("div");
    element.className = `toast ${kind}`;
    element.textContent = message;
    $("#toast-region").append(element);
    setTimeout(() => {
      element.style.opacity = "0";
      element.style.transform = "translateY(8px)";
      setTimeout(() => element.remove(), 220);
    }, 4200);
  }

  function formatNumber(value) {
    return new Intl.NumberFormat(undefined).format(Number(value) || 0);
  }

  function formatDate(value, detailed = false) {
    if (!value) return "Unknown date";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "Unknown date";
    return new Intl.DateTimeFormat(undefined, detailed
      ? { dateStyle: "medium", timeStyle: "short" }
      : { dateStyle: "medium" }).format(date);
  }

  function formatDuration(milliseconds) {
    const seconds = Math.max(0, Math.ceil(milliseconds / 1000));
    if (seconds < 60) return `about ${seconds} seconds`;
    const minutes = Math.ceil(seconds / 60);
    if (minutes < 60) return `about ${minutes} minute${minutes === 1 ? "" : "s"}`;
    const hours = Math.floor(minutes / 60);
    const remainder = minutes % 60;
    return `about ${hours}h${remainder ? ` ${remainder}m` : ""}`;
  }

  function jobFailures(job) {
    const failures = [...(job?.failures || [])];
    if (job?.status === "paused" && job.error) {
      failures.push(job.blockedFailure || {
        channel: job.currentChannel,
        error: job.error,
        at: job.updatedAt,
        blocked: true,
        pageUrl: job.currentChannel?.channelUrl
      });
    }
    return failures;
  }

  function failureRows(failures) {
    const fragment = document.createDocumentFragment();
    failures.forEach((failure, index) => {
      const channel = failure.channel || {};
      const page = failure.pageTitle || failure.pageUrl || channel.channelUrl || "No page details";
      const time = failure.at ? formatDate(failure.at, true) : "Time not recorded";
      const diagnostic = failure.diagnostic
        ? ` · DOM ${failure.diagnostic.readyState || "?"}/${failure.diagnostic.visibility || "?"} · ${failure.diagnostic.subscribeHosts ?? "?"} host(s), ${failure.diagnostic.candidateButtons ?? "?"} button(s)`
        : "";
      const row = document.createElement("div");
      row.className = "failure-row";
      const number = document.createElement("span");
      number.className = "failure-index";
      number.textContent = String(index + 1);
      const identity = document.createElement("span");
      identity.className = "failure-channel";
      const name = document.createElement("strong");
      name.textContent = channel.channelName || "Unknown channel";
      const channelRef = document.createElement("small");
      channelRef.textContent = channel.channelHandle || channel.channelId || channel.channelUrl || "";
      identity.append(name, channelRef);
      const reason = document.createElement("p");
      reason.className = "failure-reason";
      reason.append(document.createTextNode(failure.error || "Unknown failure"));
      const details = document.createElement("small");
      details.textContent = `${page} · ${time}${failure.blocked ? " · transfer paused" : ""}${diagnostic}`;
      reason.append(details);
      row.append(number, identity, reason);
      fragment.append(row);
    });
    return fragment;
  }

  function failureLogText(failures) {
    const lines = ["Subflow failure log", `Generated: ${new Date().toISOString()}`, ""];
    failures.forEach((failure, index) => {
      const channel = failure.channel || {};
      lines.push(`${index + 1}. ${channel.channelName || "Unknown channel"}`);
      lines.push(`   Channel: ${channel.channelUrl || channel.channelId || channel.channelHandle || "Unknown"}`);
      lines.push(`   Reason: ${failure.error || "Unknown failure"}`);
      if (failure.pageTitle) lines.push(`   Page: ${failure.pageTitle}`);
      if (failure.pageUrl) lines.push(`   URL: ${failure.pageUrl}`);
      if (failure.at) lines.push(`   Time: ${failure.at}`);
      if (failure.diagnostic) {
        lines.push(`   DOM: ready=${failure.diagnostic.readyState || "unknown"}, visibility=${failure.diagnostic.visibility || "unknown"}, subscribeHosts=${failure.diagnostic.subscribeHosts ?? "unknown"}, candidateButtons=${failure.diagnostic.candidateButtons ?? "unknown"}`);
      }
      lines.push("");
    });
    return lines.join("\n");
  }

  function syncSelection(force = false) {
    const library = state.library;
    if (!library) {
      selected = new Set();
      currentLibraryId = null;
      return;
    }
    if (force || currentLibraryId !== library.id) {
      selected = new Set(library.channels.map(channelKey).filter(Boolean));
      currentLibraryId = library.id;
      search = "";
      page = 1;
      $("#channel-search").value = "";
    } else {
      const valid = new Set(library.channels.map(channelKey));
      selected = new Set([...selected].filter((key) => valid.has(key)));
    }
  }

  function selectedChannels() {
    return (state.library?.channels || []).filter((channel) => selected.has(channelKey(channel)));
  }

  function filteredChannels() {
    const channels = state.library?.channels || [];
    if (!search) return channels;
    const query = search.toLocaleLowerCase();
    return channels.filter((channel) => [
      channel.channelName,
      channel.channelHandle,
      channel.channelId,
      channel.channelUrl
    ].some((value) => String(value || "").toLocaleLowerCase().includes(query)));
  }

  function renderLibrary() {
    const library = state.library;
    $("#source-empty").hidden = Boolean(library);
    $("#library-card").hidden = !library;

    if (!library) {
      renderLaunch();
      return;
    }

    $("#library-count").textContent = formatNumber(library.channels.length);
    $("#library-meta").textContent = `${library.source === "youtube-scan" ? "Scanned from YouTube" : "Loaded from backup"} · ${formatDate(library.createdAt, true)}`;
    $("#selected-count").textContent = formatNumber(selected.size);

    const filtered = filteredChannels();
    const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    page = Math.min(page, totalPages);
    const start = (page - 1) * PAGE_SIZE;
    const channels = filtered.slice(start, start + PAGE_SIZE);
    const table = $("#channel-table");

    if (!channels.length) {
      const empty = document.createElement("div");
      empty.className = "table-empty";
      empty.textContent = "No channels match your search.";
      table.replaceChildren(empty);
    } else {
      const fragment = document.createDocumentFragment();
      channels.forEach((channel) => {
        const key = channelKey(channel);
        const row = document.createElement("label");
        row.className = "channel-row";
        row.setAttribute("role", "row");
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.dataset.channelKey = key;
        checkbox.checked = selected.has(key);
        checkbox.setAttribute("aria-label", `Select ${channel.channelName}`);
        let avatar;
        if (channel.thumbnailUrl) {
          avatar = document.createElement("img");
          avatar.className = "channel-avatar";
          avatar.src = channel.thumbnailUrl;
          avatar.alt = "";
          avatar.referrerPolicy = "no-referrer";
        } else {
          avatar = document.createElement("span");
          avatar.className = "channel-avatar fallback";
          avatar.textContent = (channel.channelName || "?").trim().charAt(0).toLocaleUpperCase();
        }
        const identity = document.createElement("span");
        identity.className = "channel-name";
        const name = document.createElement("strong");
        name.textContent = channel.channelName;
        const reference = document.createElement("small");
        reference.textContent = channel.channelHandle || channel.channelId || "YouTube channel";
        identity.append(name, reference);
        const url = document.createElement("span");
        url.className = "channel-url";
        url.textContent = channel.channelUrl.replace("https://www.youtube.com/", "youtube.com/");
        const status = document.createElement("span");
        status.className = "channel-state";
        status.textContent = "Ready";
        row.append(checkbox, avatar, identity, url, status);
        fragment.append(row);
      });
      table.replaceChildren(fragment);
    }

    const pagination = $("#pagination");
    pagination.hidden = totalPages <= 1;
    $("#page-label").textContent = `Page ${page} of ${totalPages}`;
    $("#page-prev").disabled = page <= 1;
    $("#page-next").disabled = page >= totalPages;
    renderLaunch();
  }

  function activeWorkExists() {
    return ["launching", "running"].includes(state.exportJob?.status) ||
      ["launching", "running"].includes(state.preflightJob?.status) ||
      ["running", "paused"].includes(state.importJob?.status);
  }

  function renderAssurance() {
    const account = state.destinationAccount;
    $("#dashboard-destination-name").textContent = account?.name || account?.handle || "Destination not verified";
    $("#dashboard-destination-handle").textContent = account
      ? `${account.handle || "YouTube account"} · identity locked for this transfer`
      : "Account Guard prevents wrong-account transfers.";
    $("#verify-destination").textContent = account ? "Change account" : "Verify account";
    $("#verify-destination").disabled = youtubeAccess === false || activeWorkExists();

    const plan = state.transferPlan;
    const validPlan = plan && plan.sourceLibraryId === state.library?.id &&
      plan.destinationAccount?.fingerprint === account?.fingerprint;
    const running = ["launching", "running"].includes(state.preflightJob?.status);
    $("#assurance-result").hidden = !validPlan;
    if (validPlan) {
      $("#dashboard-plan-ready").textContent = formatNumber(plan.counts.ready);
      $("#dashboard-plan-already").textContent = formatNumber(plan.counts.already);
    }
    $("#run-dashboard-preflight").disabled = youtubeAccess === false || !state.library?.channels?.length || !account || activeWorkExists();
    $("#run-dashboard-preflight").textContent = running
      ? `Analyzing… ${formatNumber(state.preflightJob?.count)} found`
      : validPlan ? "Run preflight again" : "Run smart preflight";
  }

  function renderLaunch() {
    const plan = state.transferPlan;
    const validPlan = plan && plan.sourceLibraryId === state.library?.id &&
      plan.destinationAccount?.fingerprint === state.destinationAccount?.fingerprint;
    const readyKeys = new Set((validPlan ? plan.missing : []).map(channelKey));
    const count = selectedChannels().filter((channel) => readyKeys.has(channelKey(channel))).length;
    const button = $("#start-transfer");
    button.disabled = count === 0 || !validPlan || activeWorkExists();

    if (!state.library) {
      $("#launch-title").textContent = "Select a source to begin";
      $("#launch-estimate").textContent = "Your transfer runs in a dedicated YouTube tab, so you can keep this page open.";
    } else if (!state.destinationAccount) {
      $("#launch-title").textContent = "Verify the destination account";
      $("#launch-estimate").textContent = "Account Guard makes sure subscriptions go to the correct profile.";
    } else if (!validPlan) {
      $("#launch-title").textContent = "Run Smart preflight";
      $("#launch-estimate").textContent = "Subflow will compare both accounts before making any changes.";
    } else if (!count) {
      $("#launch-title").textContent = plan.counts.ready ? "No missing channels selected" : "Destination is already up to date";
      $("#launch-estimate").textContent = plan.counts.ready ? "Select ready channels from the source list above." : "Every source channel was found at the destination.";
    } else {
      $("#launch-title").textContent = `${formatNumber(count)} verified-missing channel${count === 1 ? "" : "s"} ready`;
      const estimate = Core.estimateDuration(count, state.settings);
      $("#launch-estimate").textContent = `Estimated time: ${formatDuration(estimate)} · ${formatNumber(plan.counts.already)} duplicates removed by preflight.`;
    }
    renderAssurance();
  }

  function renderJob() {
    const card = $("#job-card");
    const importJob = state.importJob;
    const exportJob = state.exportJob;
    const importActive = importJob && ["running", "paused", "complete", "cancelled"].includes(importJob.status);
    const exportActive = exportJob && ["launching", "running", "complete", "failed"].includes(exportJob.status);
    const importNewer = importActive && (!exportActive || new Date(importJob.updatedAt) >= new Date(exportJob.updatedAt));
    const job = importNewer ? importJob : exportActive ? exportJob : null;

    card.hidden = !job;
    if (!job) return;

    const icon = $("#job-icon");
    icon.className = "job-icon";
    $("#job-stats").hidden = !importNewer;
    $("#pause-job").hidden = !importNewer || !["running", "paused"].includes(job.status);
    $("#cancel-job").hidden = !importNewer || !["running", "paused"].includes(job.status);
    $("#retry-failed").hidden = true;
    $("#job-failure-panel").hidden = true;
    $("#job-failure-log").replaceChildren();

    if (!importNewer) {
      icon.classList.add(job.status === "complete" ? "complete" : "scanning");
      $("#job-kicker").textContent = job.status === "failed" ? "Scan needs attention" : job.status === "complete" ? "Source captured" : "Scanning source account";
      $("#job-title").textContent = job.status === "failed" ? "YouTube scan stopped" : job.status === "complete" ? `${formatNumber(job.count)} subscriptions ready` : "Reading every subscription";
      $("#job-percent").textContent = job.status === "complete" ? "100%" : "…";
      $("#job-progress").style.width = job.status === "complete" ? "100%" : "42%";
      $("#job-count").textContent = `${formatNumber(job.count)} found`;
      $("#job-current").textContent = job.error || (job.status === "complete" ? "The source list is ready below." : "Keep the YouTube work tab open.");
      return;
    }

    const percent = job.total ? Math.round((job.index / job.total) * 100) : 0;
    const rollback = job.mode === "rollback";
    if (job.status === "complete") icon.classList.add("complete");
    $("#job-kicker").textContent = job.status === "paused" ? `${rollback ? "Rollback" : "Transfer"} paused` : job.status === "complete" ? `${rollback ? "Rollback" : "Transfer"} complete` : job.status === "cancelled" ? `${rollback ? "Rollback" : "Transfer"} cancelled` : `${rollback ? "Safe rollback" : "Transfer"} in progress`;
    $("#job-title").textContent = job.status === "complete" ? (rollback ? "Migration changes were undone" : "Your subscriptions have moved") : job.status === "cancelled" ? "Job stopped" : rollback ? "Removing only receipt-added channels" : "Moving your subscriptions";
    $("#job-percent").textContent = `${percent}%`;
    $("#job-progress").style.width = `${percent}%`;
    $("#job-count").textContent = `${formatNumber(job.index)} of ${formatNumber(job.total)}`;
    $("#job-current").textContent = job.status === "complete"
      ? (job.stats?.failed ? `${formatNumber(job.stats.failed)} channel${job.stats.failed === 1 ? "" : "s"} need a retry. ${job.lastError || ""}`.trim() : "All selected channels were processed.")
      : job.status === "paused"
        ? (job.error || "Paused safely. Resume whenever you're ready.")
        : `${job.currentChannel?.channelName || "Finishing up…"}${job.health?.state && job.health.state !== "healthy" ? ` · ${job.health.message}` : ""}`;
    $("#job-success").textContent = formatNumber(job.stats?.subscribed);
    $("#job-success-label").textContent = rollback ? "removed" : "added";
    $("#job-skipped").textContent = formatNumber(job.stats?.skipped);
    $("#job-skipped-label").textContent = rollback ? "already absent" : "already there";
    $("#job-failed").textContent = formatNumber(job.stats?.failed);
    $("#pause-job").textContent = job.status === "paused" ? "Resume" : "Pause";
    $("#retry-failed").hidden = job.status !== "complete" || !job.failures?.length;

    const failures = jobFailures(job);
    $("#job-failure-panel").hidden = failures.length === 0;
    $("#failure-log-title").textContent = `${formatNumber(failures.length)} failure${failures.length === 1 ? "" : "s"} explained`;
    $("#job-failure-log").replaceChildren(failureRows(failures));
  }

  function resultPill(text, className) {
    const pill = document.createElement("span");
    pill.className = className;
    pill.textContent = text;
    return pill;
  }

  function actionButton(text, className, dataName, dataValue, title = "") {
    const button = document.createElement("button");
    button.className = className;
    button.textContent = text;
    button.dataset[dataName] = dataValue;
    if (title) {
      button.title = title;
      button.setAttribute("aria-label", title);
    }
    return button;
  }

  function renderBackups() {
    const list = $("#backup-list");
    $("#backup-nav-count").textContent = formatNumber(state.backups.length);
    $("#backup-empty").hidden = state.backups.length > 0;
    list.hidden = state.backups.length === 0;
    const fragment = document.createDocumentFragment();
    state.backups.forEach((backup) => {
      const card = document.createElement("article");
      card.className = "list-card";
      const icon = document.createElement("div");
      icon.className = "list-icon";
      icon.textContent = formatNumber(backup.channels.length);
      const copy = document.createElement("div");
      const heading = document.createElement("h3");
      heading.textContent = backup.name;
      const meta = document.createElement("p");
      meta.textContent = `${formatNumber(backup.channels.length)} channels · ${formatDate(backup.createdAt, true)}`;
      copy.append(heading, meta);
      if (backup.changes) {
        const pills = document.createElement("div");
        pills.className = "result-pills";
        pills.append(
          resultPill(`+${formatNumber(backup.changes.added.length)} since last snapshot`, "ok"),
          resultPill(`−${formatNumber(backup.changes.removed.length)} removed`, "failed")
        );
        copy.append(pills);
      }
      const actions = document.createElement("div");
      actions.className = "list-actions";
      actions.append(
        actionButton("Use as source", "button secondary small", "restoreBackup", backup.id),
        actionButton("↓", "icon-button", "downloadBackup", backup.id, "Download JSON"),
        actionButton("×", "icon-button", "deleteBackup", backup.id, "Delete backup")
      );
      card.append(icon, copy, actions);
      fragment.append(card);
    });
    list.replaceChildren(fragment);
  }

  function renderActivity() {
    const list = $("#activity-list");
    $("#activity-empty").hidden = state.history.length > 0;
    list.hidden = state.history.length === 0;
    const fragment = document.createDocumentFragment();
    state.history.forEach((entry) => {
      const receipt = state.receipts.find((item) => item.id === (entry.receiptId || entry.id));
      const rollback = entry.type === "rollback";
      const canUndo = !rollback && receipt?.addedChannels?.length;
      const card = document.createElement("article");
      card.className = "list-card";
      const icon = document.createElement("div");
      icon.className = "list-icon";
      icon.textContent = rollback ? "↶" : "✓";
      const copy = document.createElement("div");
      const heading = document.createElement("h3");
      heading.textContent = `${rollback ? "Rolled back" : "Transferred"} ${formatNumber(entry.total)} subscriptions`;
      const meta = document.createElement("p");
      meta.textContent = `${entry.destinationAccount?.name || entry.destinationAccount?.handle || "YouTube destination"} · ${formatDate(entry.completedAt, true)}`;
      const pills = document.createElement("div");
      pills.className = "result-pills";
      pills.append(
        resultPill(`${formatNumber(entry.stats?.subscribed)} ${rollback ? "removed" : "added"}`, "ok"),
        resultPill(`${formatNumber(entry.stats?.skipped)} unchanged`, "skip"),
        resultPill(`${formatNumber(entry.verificationRate ?? 0)}% verified`, "ok"),
        resultPill(`${formatNumber(entry.stats?.failed)} failed`, "failed")
      );
      copy.append(heading, meta, pills);
      const actions = document.createElement("div");
      actions.className = "list-actions";
      actions.append(actionButton("Verified receipt", "button secondary small", "downloadReceipt", entry.receiptId || entry.id));
      if (canUndo) actions.append(actionButton("Undo migration", "button ghost danger small", "rollbackReceipt", receipt.id));
      if (entry.failures?.length) actions.append(actionButton("Failures", "button secondary small", "downloadFailures", entry.id));
      card.append(icon, copy, actions);
      if (entry.failures?.length) {
        const details = document.createElement("details");
        details.className = "activity-failures";
        const summary = document.createElement("summary");
        summary.textContent = `View why ${formatNumber(entry.failures.length)} channel${entry.failures.length === 1 ? "" : "s"} failed`;
        const log = document.createElement("div");
        log.className = "failure-log";
        log.append(failureRows(entry.failures));
        details.append(summary, log);
        card.append(details);
      }
      fragment.append(card);
    });
    list.replaceChildren(fragment);
  }

  function renderSettings() {
    const settings = state.settings;
    const preset = settings.preset || "custom";
    const radio = $(`input[name="preset"][value="${preset}"]`);
    if (radio) radio.checked = true;
    $("#custom-settings").hidden = preset !== "custom";
    $("#delay-ms").value = settings.delayMs;
    $("#batch-size").value = settings.batchSize;
    $("#batch-pause-ms").value = settings.batchPauseMs;
    $("#close-work-tab").checked = settings.closeWorkTab !== false;
  }

  function renderAll() {
    syncSelection();
    renderLibrary();
    renderJob();
    renderBackups();
    renderActivity();
    renderSettings();
    renderYouTubePermission();
  }

  async function loadState() {
    const response = await request("GET_STATE");
    state = response.state;
    renderAll();
  }

  async function handleFiles(files) {
    if (!files.length) return;
    const parsed = [];
    const failed = [];
    for (const file of files) {
      try {
        const isZip = file.name.toLocaleLowerCase().endsWith(".zip");
        const text = isZip
          ? await Core.extractTakeoutSubscriptionsZip(await file.arrayBuffer())
          : await file.text();
        const channels = Core.parseImportText(text, isZip ? "subscriptions.csv" : file.name);
        if (!channels.length) throw new Error("No YouTube channel links were found.");
        parsed.push(...channels);
      } catch (error) {
        failed.push(`${file.name}: ${error.message}`);
      }
    }

    if (!parsed.length) {
      toast(failed[0] || "No YouTube channels were found in those files.", "error");
      return;
    }

    const existing = state.library?.channels || [];
    const merged = Core.dedupeChannels([...existing, ...parsed]);
    const added = merged.length - existing.length;
    const response = await request("SAVE_LIBRARY", {
      channels: merged,
      name: files.length === 1 ? files[0].name : `${files.length} merged backup files`,
      source: "file"
    });
    state.library = response.library;
    state.transferPlan = null;
    syncSelection(true);
    renderLibrary();
    toast(`${formatNumber(added || merged.length)} channel${(added || merged.length) === 1 ? "" : "s"} loaded${failed.length ? ` · ${failed.length} file failed` : ""}.`, "success");
  }

  function safeFilename(value) {
    return String(value || "subflow-backup").toLocaleLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 70) || "subflow-backup";
  }

  function download(content, filename, type) {
    const blob = new Blob([content], { type });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function downloadBackup(backup) {
    const json = Core.channelsToJson(backup.channels, { backupName: backup.name });
    download(json, `${safeFilename(backup.name)}.json`, "application/json");
  }

  function showView(name) {
    $$(".nav-item").forEach((item) => item.classList.toggle("active", item.dataset.view === name));
    $$(".view").forEach((view) => view.classList.toggle("active", view.id === `view-${name}`));
    $("#breadcrumb-current").textContent = name.charAt(0).toUpperCase() + name.slice(1);
    document.body.classList.remove("menu-open");
    history.replaceState(null, "", `#${name}`);
  }

  function openDialog(dialog) {
    dialog.showModal();
    document.body.classList.add("dialog-open");
  }

  function closeDialog(dialog) {
    dialog.close();
    document.body.classList.remove("dialog-open");
  }

  function queueTransfer(channels) {
    pendingChannels = channels;
    $("#confirm-copy").textContent = `Subflow will process ${formatNumber(channels.length)} channel${channels.length === 1 ? "" : "s"} on the YouTube account currently active in Chrome.`;
    $("#final-confirm").checked = false;
    $("#confirm-start").disabled = true;
    openDialog($("#confirm-dialog"));
  }

  async function startPendingTransfer() {
    if (!pendingChannels?.length) return;
    const channels = pendingChannels;
    closeDialog($("#confirm-dialog"));
    try {
      const response = await request("START_IMPORT", { channels, settings: state.settings });
      state.importJob = response.job;
      renderJob();
      renderLaunch();
      $("#job-card").scrollIntoView({ behavior: "smooth", block: "center" });
      toast("Transfer started in a dedicated YouTube tab.", "success");
    } catch (error) {
      toast(error.message, "error");
    } finally {
      pendingChannels = null;
    }
  }

  async function saveSettings(settings) {
    clearTimeout(settingsTimer);
    state.settings = { ...state.settings, ...settings };
    renderLaunch();
    $("#settings-saved").textContent = "Saving…";
    settingsTimer = setTimeout(async () => {
      try {
        const response = await request("UPDATE_SETTINGS", { settings: state.settings });
        state.settings = response.settings;
        $("#settings-saved").textContent = "All changes saved";
      } catch (error) {
        $("#settings-saved").textContent = "Could not save changes";
        toast(error.message, "error");
      }
    }, 250);
  }

  function bindEvents() {
    const support = configuredSupport();
    $("#dashboard-support-button").hidden = !support;
    if (support) {
      $("#dashboard-support-button strong").textContent = support.label || "Buy me a coffee";
      $("#dashboard-support-button").addEventListener("click", () => ext.tabs.create({ url: support.url, active: true }));
    }
    $("#dashboard-grant-youtube").addEventListener("click", grantYouTubeAccess);
    $$(".nav-item").forEach((button) => button.addEventListener("click", () => showView(button.dataset.view)));
    window.addEventListener("hashchange", () => {
      const view = location.hash.slice(1);
      if (["transfer", "backups", "activity", "settings"].includes(view)) showView(view);
    });
    $("#mobile-menu").addEventListener("click", () => document.body.classList.toggle("menu-open"));

    $("#help-button").addEventListener("click", () => openDialog($("#help-dialog")));
    $("#help-close").addEventListener("click", () => closeDialog($("#help-dialog")));
    $$("dialog").forEach((dialog) => dialog.addEventListener("close", () => document.body.classList.remove("dialog-open")));
    $("#help-dialog").addEventListener("click", (event) => {
      if (event.target === $("#help-dialog")) closeDialog($("#help-dialog"));
    });

    const fileInput = $("#file-input");
    $("#dropzone").addEventListener("click", () => fileInput.click());
    $("#add-files").addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", async () => {
      await handleFiles([...fileInput.files]);
      fileInput.value = "";
    });

    const dropzone = $("#dropzone");
    ["dragenter", "dragover"].forEach((type) => dropzone.addEventListener(type, (event) => {
      event.preventDefault();
      dropzone.classList.add("dragging");
    }));
    ["dragleave", "drop"].forEach((type) => dropzone.addEventListener(type, (event) => {
      event.preventDefault();
      dropzone.classList.remove("dragging");
    }));
    dropzone.addEventListener("drop", (event) => handleFiles([...event.dataTransfer.files]));

    const scan = async () => {
      try {
        const response = await request("START_EXPORT");
        state.exportJob = response.job;
        renderJob();
        renderLaunch();
        toast("Scanning the source account in a YouTube tab.");
      } catch (error) {
        toast(error.message, "error");
      }
    };
    $("#scan-youtube").addEventListener("click", scan);
    $("#rescan").addEventListener("click", scan);

    $("#open-youtube").addEventListener("click", async () => {
      await request("OPEN_YOUTUBE");
      toast("Switch to the destination account, then return to Subflow.");
    });
    $("#verify-destination").addEventListener("click", async () => {
      try {
        $("#verify-destination").disabled = true;
        $("#verify-destination").textContent = "Checking YouTube…";
        const response = await request("VERIFY_DESTINATION_ACCOUNT");
        state.destinationAccount = response.account;
        state.transferPlan = null;
        renderLaunch();
        toast(`Account Guard locked ${response.account.name || response.account.handle || "the destination"}.`, "success");
      } catch (error) {
        toast(error.message, "error");
      } finally {
        $("#verify-destination").disabled = false;
        renderAssurance();
      }
    });
    $("#run-dashboard-preflight").addEventListener("click", async () => {
      try {
        const response = await request("START_PREFLIGHT");
        state.preflightJob = response.job;
        state.transferPlan = null;
        renderLaunch();
        toast("Smart preflight is comparing the destination account.");
      } catch (error) {
        toast(error.message, "error");
      }
    });

    $("#channel-search").addEventListener("input", (event) => {
      search = event.target.value.trim();
      page = 1;
      renderLibrary();
    });
    $("#channel-table").addEventListener("change", (event) => {
      const checkbox = event.target.closest("input[data-channel-key]");
      if (!checkbox) return;
      if (checkbox.checked) selected.add(checkbox.dataset.channelKey);
      else selected.delete(checkbox.dataset.channelKey);
      $("#selected-count").textContent = formatNumber(selected.size);
      renderLaunch();
    });
    $("#select-all").addEventListener("click", () => {
      (state.library?.channels || []).forEach((channel) => selected.add(channelKey(channel)));
      renderLibrary();
    });
    $("#select-none").addEventListener("click", () => {
      selected.clear();
      renderLibrary();
    });
    $("#page-prev").addEventListener("click", () => { page -= 1; renderLibrary(); });
    $("#page-next").addEventListener("click", () => { page += 1; renderLibrary(); });

    $("#clear-library").addEventListener("click", async () => {
      if (!confirm("Clear the current source list? Saved backups will not be deleted.")) return;
      await request("CLEAR_LIBRARY");
      state.library = null;
      syncSelection(true);
      renderLibrary();
    });
    $("#library-menu").addEventListener("click", () => {
      if (!state.library) return;
      downloadBackup({ ...state.library, name: `subflow-backup-${new Date().toISOString().slice(0, 10)}` });
      toast("JSON backup downloaded.", "success");
    });
    $("#share-pack").addEventListener("click", () => {
      const channels = selectedChannels();
      if (!channels.length) return toast("Select at least one channel for the pack.", "error");
      const title = prompt("Name this Subscription Pack:", "My YouTube channels");
      if (!title) return;
      const description = prompt("Optional description:", "A channel collection shared with Subflow") || "";
      const pack = Core.channelsToPack(channels, { title, description });
      download(pack, `${safeFilename(title)}.subflow`, "application/json");
      toast(`Shareable pack created with ${formatNumber(channels.length)} channels.`, "success");
    });

    $("#start-transfer").addEventListener("click", () => {
      const ready = new Set((state.transferPlan?.missing || []).map(channelKey));
      queueTransfer(selectedChannels().filter((channel) => ready.has(channelKey(channel))));
    });
    $("#final-confirm").addEventListener("change", (event) => { $("#confirm-start").disabled = !event.target.checked; });
    $("#confirm-cancel").addEventListener("click", () => closeDialog($("#confirm-dialog")));
    $("#confirm-start").addEventListener("click", startPendingTransfer);

    $("#pause-job").addEventListener("click", async () => {
      try {
        const type = state.importJob?.status === "paused" ? "RESUME_IMPORT" : "PAUSE_IMPORT";
        const response = await request(type);
        state.importJob = response.job;
        renderJob();
      } catch (error) {
        toast(error.message, "error");
      }
    });
    $("#cancel-job").addEventListener("click", async () => {
      if (!confirm("Cancel this transfer? Channels already added will stay subscribed.")) return;
      const response = await request("CANCEL_IMPORT");
      state.importJob = response.job;
      renderJob();
      renderLaunch();
    });
    $("#retry-failed").addEventListener("click", () => {
      const failures = state.importJob?.failures?.map((item) => item.channel) || [];
      if (failures.length) queueTransfer(failures);
    });
    $("#copy-failure-log").addEventListener("click", async () => {
      const failures = jobFailures(state.importJob);
      if (!failures.length) return;
      try {
        await navigator.clipboard.writeText(failureLogText(failures));
        toast("Failure log copied to the clipboard.", "success");
      } catch (_) {
        download(failureLogText(failures), `subflow-failure-log-${new Date().toISOString().slice(0, 10)}.txt`, "text/plain");
        toast("Clipboard access was unavailable, so the log was downloaded.");
      }
    });

    $("#backup-current").addEventListener("click", async () => {
      try {
        const response = await request("SAVE_BACKUP", {
          name: `Manual backup · ${new Date().toLocaleString()}`,
          channels: state.library?.channels || []
        });
        state.backups = [response.backup, ...state.backups];
        renderBackups();
        toast("Backup saved locally.", "success");
      } catch (error) {
        toast(error.message, "error");
      }
    });
    $("#backup-list").addEventListener("click", async (event) => {
      const restore = event.target.closest("[data-restore-backup]");
      const downloadButton = event.target.closest("[data-download-backup]");
      const remove = event.target.closest("[data-delete-backup]");
      try {
        if (restore) {
          const response = await request("RESTORE_BACKUP", { id: restore.dataset.restoreBackup });
          state.library = response.library;
          state.transferPlan = null;
          syncSelection(true);
          renderLibrary();
          showView("transfer");
          toast("Backup is ready as your source.", "success");
        }
        if (downloadButton) {
          const backup = state.backups.find((item) => item.id === downloadButton.dataset.downloadBackup);
          if (backup) downloadBackup(backup);
        }
        if (remove) {
          if (!confirm("Delete this local backup?")) return;
          await request("DELETE_BACKUP", { id: remove.dataset.deleteBackup });
          state.backups = state.backups.filter((item) => item.id !== remove.dataset.deleteBackup);
          renderBackups();
        }
      } catch (error) {
        toast(error.message, "error");
      }
    });

    $("#clear-history").addEventListener("click", async () => {
      await request("CLEAR_HISTORY");
      state.history = [];
      state.receipts = [];
      renderActivity();
    });
    $("#activity-list").addEventListener("click", async (event) => {
      const failureButton = event.target.closest("[data-download-failures]");
      const receiptButton = event.target.closest("[data-download-receipt]");
      const rollbackButton = event.target.closest("[data-rollback-receipt]");
      if (rollbackButton) {
        const receipt = state.receipts.find((item) => item.id === rollbackButton.dataset.rollbackReceipt);
        if (!receipt) return toast("The original receipt could not be found.", "error");
        if (!confirm(`Undo this migration? Subflow will unsubscribe only the ${receipt.addedChannels.length} channels recorded as newly added in this receipt.`)) return;
        if (prompt('Type UNDO to confirm. Existing subscriptions from before the migration are protected.') !== "UNDO") return;
        try {
          const response = await request("START_ROLLBACK", { receiptId: receipt.id });
          state.importJob = response.job;
          showView("transfer");
          renderJob();
          toast("Safe rollback started. Account Guard will stop it if the account changes.");
        } catch (error) {
          toast(error.message, "error");
        }
      }
      if (failureButton) {
        const entry = state.history.find((item) => item.id === failureButton.dataset.downloadFailures);
        if (!entry) return;
        const channels = entry.failures.map((item) => item.channel);
        download(Core.channelsToJson(channels, { note: "Channels that failed during a Subflow transfer" }), `subflow-failures-${new Date().toISOString().slice(0, 10)}.json`, "application/json");
      }
      if (receiptButton) {
        try {
          const response = await request("GET_RECEIPT", { id: receiptButton.dataset.downloadReceipt });
          const receipt = response.receipt;
          download(JSON.stringify(receipt, null, 2), `subflow-verified-receipt-${receipt.completedAt.slice(0, 10)}.json`, "application/json");
          toast("Verified transfer receipt downloaded.", "success");
        } catch (error) {
          toast(error.message, "error");
        }
      }
    });

    $$('input[name="preset"]').forEach((input) => input.addEventListener("change", () => {
      const preset = input.value;
      $("#custom-settings").hidden = preset !== "custom";
      if (PRESETS[preset]) saveSettings({ ...PRESETS[preset], closeWorkTab: $("#close-work-tab").checked });
      else saveSettings({ preset: "custom" });
    }));
    ["#delay-ms", "#batch-size", "#batch-pause-ms"].forEach((selector) => $(selector).addEventListener("input", () => {
      saveSettings({
        preset: "custom",
        delayMs: Number($("#delay-ms").value),
        batchSize: Number($("#batch-size").value),
        batchPauseMs: Number($("#batch-pause-ms").value)
      });
      $('input[name="preset"][value="custom"]').checked = true;
      $("#custom-settings").hidden = false;
    }));
    $("#close-work-tab").addEventListener("change", (event) => saveSettings({ closeWorkTab: event.target.checked }));

    ext.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (changes.library) {
        state.library = changes.library.newValue || null;
        syncSelection(true);
        renderLibrary();
      }
      if (changes.backups) { state.backups = changes.backups.newValue || []; renderBackups(); }
      if (changes.history) { state.history = changes.history.newValue || []; renderActivity(); }
      if (changes.settings) { state.settings = changes.settings.newValue || state.settings; renderSettings(); renderLaunch(); }
      if (changes.exportJob) { state.exportJob = changes.exportJob.newValue || null; renderJob(); renderLaunch(); }
      if (changes.preflightJob) { state.preflightJob = changes.preflightJob.newValue || null; renderLaunch(); }
      if (changes.importJob) { state.importJob = changes.importJob.newValue || null; renderJob(); renderLaunch(); }
      if (changes.destinationAccount) { state.destinationAccount = changes.destinationAccount.newValue || null; renderLaunch(); }
      if (changes.transferPlan) { state.transferPlan = changes.transferPlan.newValue || null; renderLaunch(); }
      if (changes.receipts) { state.receipts = changes.receipts.newValue || []; renderActivity(); }
    });
  }

  async function init() {
    bindEvents();
    const initialView = location.hash.slice(1);
    showView(["transfer", "backups", "activity", "settings"].includes(initialView) ? initialView : "transfer");
    try {
      await Promise.all([loadState(), refreshYouTubeAccess()]);
    } catch (error) {
      toast(`Subflow could not load: ${error.message}`, "error");
    }
  }

  init();
})();
