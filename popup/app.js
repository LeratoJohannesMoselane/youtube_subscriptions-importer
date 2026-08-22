(() => {
  "use strict";

  const ext = globalThis.browser || globalThis.chrome;
  const Core = globalThis.SubflowCore;
  const YOUTUBE_ORIGINS = ["https://www.youtube.com/*", "https://youtube.com/*"];
  const PRESETS = {
    safe: { preset: "safe", delayMs: 4000, batchSize: 20, batchPauseMs: 25000 },
    balanced: { preset: "balanced", delayMs: 2500, batchSize: 25, batchPauseMs: 15000 },
    fast: { preset: "fast", delayMs: 1200, batchSize: 35, batchPauseMs: 10000 }
  };
  let state = {
    library: null,
    settings: { ...PRESETS.balanced, closeWorkTab: true },
    exportJob: null,
    preflightJob: null,
    importJob: null,
    destinationAccount: null,
    transferPlan: null,
    receipts: []
  };
  let toastTimer = null;
  let youtubeAccess = null;

  const $ = (selector) => document.querySelector(selector);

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
      // Chromium grants required host permissions at install time. Older
      // browsers without the Promise-based permissions API can proceed.
      youtubeAccess = true;
    }
    renderPermission();
    return youtubeAccess;
  }

  function renderPermission() {
    $("#youtube-permission-card").hidden = youtubeAccess !== false;
    $("#scan-youtube").disabled = youtubeAccess === false;
    $("#verify-account").disabled = youtubeAccess === false || activeWork();
  }

  async function grantYouTubeAccess() {
    try {
      const granted = await ext.permissions.request({ origins: YOUTUBE_ORIGINS });
      youtubeAccess = Boolean(granted);
      renderPermission();
      if (!granted) return toast("YouTube access was not granted. Subflow cannot scan or transfer without it.", true);
      const tabs = await ext.tabs.query({ url: YOUTUBE_ORIGINS });
      await Promise.all(tabs.map((tab) => ext.tabs.reload(tab.id).catch(() => undefined)));
      toast("YouTube access granted. Existing YouTube tabs were refreshed.");
    } catch (error) {
      toast(`Could not request YouTube access: ${error.message}`, true);
    }
  }

  async function request(type, payload = {}) {
    const response = await ext.runtime.sendMessage({ type, ...payload });
    if (!response?.ok) throw new Error(response?.error || "Subflow could not complete that request.");
    return response;
  }

  function toast(message, error = false) {
    clearTimeout(toastTimer);
    const element = $("#toast");
    element.textContent = message;
    element.classList.toggle("error", error);
    element.hidden = false;
    toastTimer = setTimeout(() => { element.hidden = true; }, 3500);
  }

  function formatNumber(value) {
    return new Intl.NumberFormat().format(Number(value) || 0);
  }

  function formatDate(value) {
    if (!value) return "Loaded locally";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "Loaded locally";
    return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date);
  }

  function formatDuration(milliseconds) {
    const minutes = Math.max(1, Math.ceil(milliseconds / 60000));
    if (minutes < 60) return `About ${minutes} min`;
    const hours = Math.floor(minutes / 60);
    return `About ${hours}h ${minutes % 60}m`;
  }

  function activeWork() {
    return ["launching", "running"].includes(state.exportJob?.status) ||
      ["launching", "running"].includes(state.preflightJob?.status) ||
      ["running", "paused"].includes(state.importJob?.status);
  }

  function latestFailures(job) {
    const failures = [...(job?.failures || [])];
    if (job?.blockedFailure) failures.push(job.blockedFailure);
    return failures;
  }

  function renderSource() {
    const library = state.library;
    $("#source-empty").hidden = Boolean(library);
    $("#source-ready").hidden = !library;
    if (library) {
      $("#library-count").textContent = formatNumber(library.channels.length);
      const sourceLabel = library.account?.name || library.account?.handle || (library.source === "youtube-scan" ? "YouTube scan" : "Backup file");
      $("#library-meta").textContent = `${sourceLabel} · ${formatDate(library.createdAt)}`;
    }
    renderLaunch();
  }

  function renderDestination() {
    const account = state.destinationAccount;
    $("#destination-unverified").hidden = Boolean(account);
    $("#destination-verified").hidden = !account;
    $("#verify-account").disabled = youtubeAccess === false || activeWork();
    $("#verify-account-label").textContent = account ? "Verify a different account" : "Verify active YouTube account";
    if (account) {
      $("#destination-name").textContent = account.name || "YouTube account";
      $("#destination-handle").textContent = account.handle || "Identity locked for this transfer";
      const avatar = $("#destination-avatar");
      avatar.textContent = (account.name || account.handle || "D").replace(/^@/, "").charAt(0).toLocaleUpperCase();
      if (account.avatarUrl) {
        const image = document.createElement("img");
        image.src = account.avatarUrl;
        image.alt = "";
        image.referrerPolicy = "no-referrer";
        avatar.replaceChildren(image);
      }
    }
  }

  function renderPreflight() {
    const job = state.preflightJob;
    const plan = state.transferPlan;
    const running = ["launching", "running"].includes(job?.status);
    const validPlan = plan && plan.sourceLibraryId === state.library?.id &&
      plan.destinationAccount?.fingerprint === state.destinationAccount?.fingerprint;
    $("#preflight-empty").hidden = running || Boolean(validPlan);
    $("#preflight-running").hidden = !running;
    $("#preflight-ready").hidden = !validPlan;
    $("#run-preflight").disabled = youtubeAccess === false || !state.library?.channels?.length || !state.destinationAccount || activeWork();
    $("#preflight-count").textContent = formatNumber(job?.count);
    if (validPlan) {
      $("#plan-ready").textContent = formatNumber(plan.counts.ready);
      $("#plan-already").textContent = formatNumber(plan.counts.already);
    }
    if (job?.status === "failed" && !validPlan) {
      $("#preflight-empty").hidden = false;
      $("#preflight-empty small").textContent = job.error || "Analysis failed. Try again.";
    }
  }

  function renderLaunch() {
    const plan = state.transferPlan;
    const planValid = plan && plan.sourceLibraryId === state.library?.id &&
      plan.destinationAccount?.fingerprint === state.destinationAccount?.fingerprint;
    const count = planValid ? plan.counts.ready : 0;
    const button = $("#start-transfer");
    button.disabled = !count || !planValid || activeWork();
    if (!state.library?.channels?.length) $("#transfer-estimate").textContent = "Choose a source to begin";
    else if (!state.destinationAccount) $("#transfer-estimate").textContent = "Verify the destination account";
    else if (!planValid) $("#transfer-estimate").textContent = "Run Smart preflight first";
    else if (!count) $("#transfer-estimate").textContent = "Destination is already up to date";
    else $("#transfer-estimate").textContent = `${formatNumber(count)} missing · ${formatDuration(Core.estimateDuration(count, state.settings))}`;
    $("#speed-select").value = state.settings.preset || "custom";
  }

  function renderJob() {
    const importJob = state.importJob;
    const exportJob = state.exportJob;
    const importVisible = importJob && ["running", "paused", "complete", "cancelled"].includes(importJob.status);
    const exportVisible = exportJob && ["launching", "running", "complete", "failed"].includes(exportJob.status);
    const useImport = importVisible && (!exportVisible || new Date(importJob.updatedAt) >= new Date(exportJob.updatedAt));
    const job = useImport ? importJob : exportVisible ? exportJob : null;
    const card = $("#job-card");
    card.hidden = !job;

    const busy = job && (["launching", "running"].includes(job.status) || (useImport && job.status === "paused"));
    $("#setup-flow").hidden = Boolean(busy);
    $("#intro").hidden = Boolean(busy);
    if (!job) return;

    const icon = $("#status-icon");
    icon.className = "status-icon";
    $("#job-stats").hidden = !useImport;
    $("#pause-job").hidden = !useImport || !["running", "paused"].includes(job.status);
    $("#cancel-job").hidden = !useImport || !["running", "paused"].includes(job.status);
    $("#retry-failed").hidden = true;
    $("#failure-box").hidden = true;

    if (!useImport) {
      if (job.status === "complete") icon.classList.add("complete");
      else icon.classList.add("scanning");
      $("#job-kicker").textContent = job.status === "failed" ? "Scan failed" : job.status === "complete" ? "Source ready" : "Scanning YouTube";
      $("#job-title").textContent = job.status === "failed" ? "Could not scan subscriptions" : job.status === "complete" ? `${formatNumber(job.count)} subscriptions found` : "Reading subscriptions";
      $("#job-percent").textContent = job.status === "complete" ? "100%" : "…";
      $("#job-progress").style.width = job.status === "complete" ? "100%" : "45%";
      $("#job-count").textContent = `${formatNumber(job.count)} found`;
      $("#job-current").textContent = job.error || (job.status === "complete" ? "Ready to transfer" : "Keep the work tab open");
      return;
    }

    const percent = job.total ? Math.round((job.index / job.total) * 100) : 0;
    const rollback = job.mode === "rollback";
    if (job.status === "complete") icon.classList.add("complete");
    $("#job-kicker").textContent = job.status === "paused" ? `${rollback ? "Rollback" : "Transfer"} paused` : job.status === "complete" ? `${rollback ? "Rollback" : "Transfer"} complete` : job.status === "cancelled" ? "Job stopped" : rollback ? "Safe rollback" : "Transfer in progress";
    $("#job-title").textContent = job.status === "complete" ? (rollback ? "Migration safely undone" : "Subscriptions processed") : job.currentChannel?.channelName || (rollback ? "Undoing migration" : "Moving subscriptions");
    $("#job-percent").textContent = `${percent}%`;
    $("#job-progress").style.width = `${percent}%`;
    $("#job-count").textContent = `${formatNumber(job.index)} of ${formatNumber(job.total)}`;
    $("#job-current").textContent = job.error || (job.status === "complete" ? "Transfer finished" : `${job.currentChannel?.channelName || "Finishing…"}${job.health?.state && job.health.state !== "healthy" ? ` · ${job.health.message}` : ""}`);
    $("#job-success").textContent = formatNumber(job.stats?.subscribed);
    $("#job-success-label").textContent = rollback ? "removed" : "added";
    $("#job-skipped").textContent = formatNumber(job.stats?.skipped);
    $("#job-skipped-label").textContent = rollback ? "absent" : "skipped";
    $("#job-failed").textContent = formatNumber(job.stats?.failed);
    $("#pause-job").textContent = job.status === "paused" ? "Resume" : "Pause";
    $("#retry-failed").hidden = job.status !== "complete" || !job.failures?.length;

    const failures = latestFailures(job);
    if (failures.length) {
      const latest = failures[failures.length - 1];
      $("#failure-box").hidden = false;
      $("#failure-reason").textContent = `${latest.channel?.channelName || "Channel"}: ${latest.error || "Unknown failure"}`;
    }
  }

  function renderAll() {
    renderSource();
    renderDestination();
    renderPreflight();
    renderJob();
    renderLaunch();
    renderPermission();
  }

  async function loadState() {
    const response = await request("GET_STATE");
    state = { ...state, ...response.state };
    renderAll();
  }

  async function handleFiles(files) {
    if (!files.length) return;
    const channels = [];
    const errors = [];
    for (const file of files) {
      try {
        const text = file.name.toLocaleLowerCase().endsWith(".zip")
          ? await Core.extractTakeoutSubscriptionsZip(await file.arrayBuffer())
          : await file.text();
        const parsed = Core.parseImportText(text, file.name.endsWith(".zip") ? "subscriptions.csv" : file.name);
        if (!parsed.length) throw new Error("no channels found");
        channels.push(...parsed);
      } catch (error) {
        errors.push(`${file.name}: ${error.message}`);
      }
    }
    if (!channels.length) return toast(errors[0] || "No YouTube channels found.", true);

    const merged = Core.dedupeChannels([...(state.library?.channels || []), ...channels]);
    const response = await request("SAVE_LIBRARY", {
      channels: merged,
      name: files.length === 1 ? files[0].name : `${files.length} merged files`,
      source: "file"
    });
    state.library = response.library;
    state.transferPlan = null;
    renderAll();
    toast(`${formatNumber(merged.length)} subscriptions loaded.`);
  }

  async function openDashboard(view = "transfer") {
    try {
      await request("OPEN_DASHBOARD", { view });
      window.close();
    } catch (error) {
      toast(error.message, true);
    }
  }

  async function startTransfer(channels) {
    try {
      const response = await request("START_IMPORT", { channels, settings: state.settings });
      state.importJob = response.job;
      renderAll();
      toast("Transfer started in the YouTube work tab.");
    } catch (error) {
      toast(error.message, true);
    }
  }

  function bindEvents() {
    const support = configuredSupport();
    $("#support-button").hidden = !support;
    if (support) {
      $("#support-button").lastChild.textContent = ` ${support.label || "Buy me a coffee"}`;
      $("#support-button").addEventListener("click", () => ext.tabs.create({ url: support.url, active: true }));
    }
    $("#grant-youtube-access").addEventListener("click", grantYouTubeAccess);
    $("#open-dashboard").addEventListener("click", () => openDashboard("transfer"));
    $("#open-backups").addEventListener("click", () => openDashboard("backups"));
    $("#open-activity").addEventListener("click", () => openDashboard("activity"));
    $("#open-settings").addEventListener("click", () => openDashboard("settings"));
    $("#customize-source").addEventListener("click", () => openDashboard("transfer"));
    $("#view-failure-log").addEventListener("click", () => openDashboard("transfer"));

    const fileInput = $("#file-input");
    $("#choose-file").addEventListener("click", () => fileInput.click());
    $("#add-files").addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", async () => {
      await handleFiles([...fileInput.files]);
      fileInput.value = "";
    });

    $("#scan-youtube").addEventListener("click", async () => {
      try {
        const response = await request("START_EXPORT");
        state.exportJob = response.job;
        renderAll();
      } catch (error) {
        toast(error.message, true);
      }
    });

    $("#clear-source").addEventListener("click", async () => {
      if (!confirm("Clear the current source list? Saved backups remain available.")) return;
      await request("CLEAR_LIBRARY");
      state.library = null;
      renderSource();
    });

    $("#open-youtube").addEventListener("click", async () => {
      try { await request("OPEN_YOUTUBE"); } catch (error) { toast(error.message, true); }
    });
    $("#verify-account").addEventListener("click", async () => {
      const button = $("#verify-account");
      button.disabled = true;
      $("#verify-account-label").textContent = "Checking YouTube…";
      try {
        const response = await request("VERIFY_DESTINATION_ACCOUNT");
        state.destinationAccount = response.account;
        state.transferPlan = null;
        renderAll();
        toast(`Account Guard locked ${response.account.name || response.account.handle || "the destination account"}.`);
      } catch (error) {
        toast(error.message, true);
      } finally {
        button.disabled = false;
        renderDestination();
      }
    });
    $("#run-preflight").addEventListener("click", async () => {
      try {
        const response = await request("START_PREFLIGHT");
        state.preflightJob = response.job;
        state.transferPlan = null;
        renderAll();
      } catch (error) {
        toast(error.message, true);
      }
    });

    $("#speed-select").addEventListener("change", async (event) => {
      const preset = event.target.value;
      if (preset === "custom") return openDashboard("settings");
      try {
        const response = await request("UPDATE_SETTINGS", {
          settings: { ...state.settings, ...PRESETS[preset] }
        });
        state.settings = response.settings;
        renderLaunch();
      } catch (error) {
        toast(error.message, true);
      }
    });

    $("#start-transfer").addEventListener("click", () => startTransfer(state.transferPlan?.missing || []));
    $("#pause-job").addEventListener("click", async () => {
      try {
        const type = state.importJob?.status === "paused" ? "RESUME_IMPORT" : "PAUSE_IMPORT";
        const response = await request(type);
        state.importJob = response.job;
        renderAll();
      } catch (error) {
        toast(error.message, true);
      }
    });
    $("#cancel-job").addEventListener("click", async () => {
      if (!confirm("Cancel the transfer? Subscriptions already added will remain.")) return;
      const response = await request("CANCEL_IMPORT");
      state.importJob = response.job;
      renderAll();
    });
    $("#retry-failed").addEventListener("click", () => {
      const failed = state.importJob?.failures?.map((item) => item.channel) || [];
      if (!state.destinationAccount || !state.transferPlan) {
        toast("Verify the destination and run Smart preflight before retrying.", true);
        $("#setup-flow").hidden = false;
        $("#setup-flow").scrollIntoView({ behavior: "smooth" });
        return;
      }
      if (failed.length) startTransfer(failed);
    });

    ext.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (changes.library) state.library = changes.library.newValue || null;
      if (changes.settings) state.settings = changes.settings.newValue || state.settings;
      if (changes.exportJob) state.exportJob = changes.exportJob.newValue || null;
      if (changes.preflightJob) state.preflightJob = changes.preflightJob.newValue || null;
      if (changes.importJob) state.importJob = changes.importJob.newValue || null;
      if (changes.destinationAccount) state.destinationAccount = changes.destinationAccount.newValue || null;
      if (changes.transferPlan) state.transferPlan = changes.transferPlan.newValue || null;
      if (changes.receipts) state.receipts = changes.receipts.newValue || [];
      renderAll();
    });
  }

  bindEvents();
  Promise.all([loadState(), refreshYouTubeAccess()]).catch((error) => toast(error.message, true));
})();
