(() => {
  "use strict";

  const Core = globalThis.SubflowCore;
  const PRESETS = {
    safe: { preset: "safe", delayMs: 4000, batchSize: 20, batchPauseMs: 25000 },
    balanced: { preset: "balanced", delayMs: 2500, batchSize: 25, batchPauseMs: 15000 },
    fast: { preset: "fast", delayMs: 1200, batchSize: 35, batchPauseMs: 10000 }
  };
  let state = {
    library: null,
    settings: { ...PRESETS.balanced, closeWorkTab: true },
    exportJob: null,
    importJob: null
  };
  let toastTimer = null;

  const $ = (selector) => document.querySelector(selector);

  async function request(type, payload = {}) {
    const response = await chrome.runtime.sendMessage({ type, ...payload });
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
    return ["launching", "running"].includes(state.exportJob?.status) || ["running", "paused"].includes(state.importJob?.status);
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
      $("#library-meta").textContent = `${library.source === "youtube-scan" ? "YouTube scan" : "Backup file"} · ${formatDate(library.createdAt)}`;
    }
    renderLaunch();
  }

  function renderLaunch() {
    const count = state.library?.channels?.length || 0;
    const confirmed = $("#destination-confirmed").checked;
    const button = $("#start-transfer");
    button.disabled = !count || !confirmed || activeWork();
    if (!count) $("#transfer-estimate").textContent = "Choose a source to begin";
    else if (!confirmed) $("#transfer-estimate").textContent = "Confirm the destination account";
    else $("#transfer-estimate").textContent = `${formatNumber(count)} channels · ${formatDuration(Core.estimateDuration(count, state.settings))}`;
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
    if (job.status === "complete") icon.classList.add("complete");
    $("#job-kicker").textContent = job.status === "paused" ? "Transfer paused" : job.status === "complete" ? "Transfer complete" : job.status === "cancelled" ? "Transfer stopped" : "Transfer in progress";
    $("#job-title").textContent = job.status === "complete" ? "Subscriptions processed" : job.currentChannel?.channelName || "Moving subscriptions";
    $("#job-percent").textContent = `${percent}%`;
    $("#job-progress").style.width = `${percent}%`;
    $("#job-count").textContent = `${formatNumber(job.index)} of ${formatNumber(job.total)}`;
    $("#job-current").textContent = job.error || (job.status === "complete" ? "Transfer finished" : job.currentChannel?.channelName || "Finishing…");
    $("#job-success").textContent = formatNumber(job.stats?.subscribed);
    $("#job-skipped").textContent = formatNumber(job.stats?.skipped);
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
    renderJob();
    renderLaunch();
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
        const parsed = Core.parseImportText(await file.text(), file.name);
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
    renderSource();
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
    $("#destination-confirmed").addEventListener("change", renderLaunch);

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

    $("#start-transfer").addEventListener("click", () => startTransfer(state.library?.channels || []));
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
      if (!$("#destination-confirmed").checked) {
        toast("Confirm the destination account below before retrying.", true);
        $("#setup-flow").hidden = false;
        $("#setup-flow").scrollIntoView({ behavior: "smooth" });
        return;
      }
      if (failed.length) startTransfer(failed);
    });

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (changes.library) state.library = changes.library.newValue || null;
      if (changes.settings) state.settings = changes.settings.newValue || state.settings;
      if (changes.exportJob) state.exportJob = changes.exportJob.newValue || null;
      if (changes.importJob) state.importJob = changes.importJob.newValue || null;
      renderAll();
    });
  }

  bindEvents();
  loadState().catch((error) => toast(error.message, true));
})();
