(function attachSubflowCore(root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.SubflowCore = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function createCore() {
  "use strict";

  const CHANNEL_ID = /^UC[\w-]{22}$/i;
  const HANDLE = /^@[\p{L}\p{N}_.-]{3,}$/u;

  function clean(value) {
    return String(value ?? "").replace(/^\uFEFF/, "").trim();
  }

  function canonicalChannelUrl(input) {
    let value = clean(input);
    if (!value) return null;

    if (CHANNEL_ID.test(value)) {
      return `https://www.youtube.com/channel/${value}`;
    }

    if (HANDLE.test(value)) {
      return `https://www.youtube.com/${value}`;
    }

    if (/^(?:www\.)?youtube\.com\//i.test(value)) value = `https://${value}`;
    if (/^youtu\.be\//i.test(value)) return null;

    try {
      const url = new URL(value);
      if (!["youtube.com", "www.youtube.com", "m.youtube.com"].includes(url.hostname.toLowerCase())) {
        return null;
      }

      const parts = url.pathname.split("/").filter(Boolean);
      if (!parts.length) return null;
      const first = parts[0];
      let decodedFirst = first;
      try { decodedFirst = decodeURIComponent(first); } catch (_) { /* Keep the encoded path. */ }

      if (first.toLowerCase() === "channel" && CHANNEL_ID.test(parts[1] || "")) {
        return `https://www.youtube.com/channel/${parts[1]}`;
      }
      if (decodedFirst.startsWith("@") && HANDLE.test(decodedFirst)) {
        return `https://www.youtube.com/${decodedFirst}`;
      }
      if (["c", "user"].includes(first.toLowerCase()) && parts[1]) {
        return `https://www.youtube.com/${first}/${encodeURIComponent(decodeURIComponent(parts[1]))}`;
      }
    } catch (_) {
      return null;
    }

    return null;
  }

  function channelKey(channel) {
    const id = clean(channel?.channelId || channel?.id);
    if (CHANNEL_ID.test(id)) return id;
    const url = canonicalChannelUrl(channel?.channelUrl || channel?.url || channel?.link || "");
    return url ? url.toLowerCase() : null;
  }

  function channelIdFromUrl(url) {
    const canonical = canonicalChannelUrl(url);
    if (!canonical) return null;
    const match = canonical.match(/\/channel\/(UC[\w-]{22})$/i);
    return match ? match[1] : null;
  }

  function handleFromUrl(url) {
    const canonical = canonicalChannelUrl(url);
    if (!canonical) return null;
    const match = canonical.match(/youtube\.com\/(@[\p{L}\p{N}_.-]+)$/u);
    return match ? match[1] : null;
  }

  function normalizeChannel(raw, index = 0) {
    if (typeof raw === "string") raw = { channelUrl: raw };
    if (!raw || typeof raw !== "object") return null;

    const candidateUrl = raw.channelUrl || raw.url || raw.link || raw.channel_url || raw["Channel Url"] || raw["Channel URL"];
    const candidateId = clean(raw.channelId || raw.channel_id || raw.id || raw["Channel Id"] || raw["Channel ID"]);
    const candidateHandle = clean(raw.channelHandle || raw.handle || "");
    const url = canonicalChannelUrl(candidateUrl) || canonicalChannelUrl(candidateId) || canonicalChannelUrl(candidateHandle);
    if (!url) return null;

    const channelId = CHANNEL_ID.test(candidateId) ? candidateId : channelIdFromUrl(url);
    const handle = HANDLE.test(candidateHandle) ? candidateHandle : handleFromUrl(url);
    const fallbackName = handle || channelId || `Channel ${index + 1}`;

    return {
      channelId: channelId || null,
      channelName: clean(raw.channelName || raw.name || raw.title || raw.channel_title || raw["Channel Title"] || raw["Channel Name"]) || fallbackName,
      channelHandle: handle || null,
      channelUrl: url,
      thumbnailUrl: clean(raw.thumbnailUrl || raw.thumbnail || raw.avatar || "") || null,
      subscriberCount: clean(raw.subscriberCount || raw.subscribers || "") || null
    };
  }

  function dedupeChannels(channels) {
    const seen = new Set();
    const output = [];
    for (const item of channels || []) {
      const normalized = normalizeChannel(item, output.length);
      const key = channelKey(normalized);
      if (!normalized || !key || seen.has(key)) continue;
      seen.add(key);
      output.push(normalized);
    }
    return output;
  }

  // RFC 4180-style parser with support for quoted commas and line breaks.
  function parseCsv(text) {
    const rows = [];
    let row = [];
    let cell = "";
    let quoted = false;
    const input = String(text || "").replace(/^\uFEFF/, "");

    for (let i = 0; i < input.length; i += 1) {
      const char = input[i];
      if (quoted) {
        if (char === '"' && input[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else if (char === '"') {
          quoted = false;
        } else {
          cell += char;
        }
      } else if (char === '"') {
        quoted = true;
      } else if (char === ",") {
        row.push(cell.trim());
        cell = "";
      } else if (char === "\n") {
        row.push(cell.trim());
        if (row.some(Boolean)) rows.push(row);
        row = [];
        cell = "";
      } else if (char !== "\r") {
        cell += char;
      }
    }
    row.push(cell.trim());
    if (row.some(Boolean)) rows.push(row);
    return rows;
  }

  function rowsToChannels(rows) {
    if (!rows.length) return [];
    const first = rows[0].map((value) => value.toLowerCase().replace(/[^a-z0-9]/g, ""));
    const hasHeader = first.some((value) => ["channelid", "channelurl", "channeltitle", "channelname", "url", "link"].includes(value));
    const header = hasHeader ? first : [];
    const body = hasHeader ? rows.slice(1) : rows;

    const findColumn = (...names) => {
      const normalized = names.map((name) => name.replace(/[^a-z0-9]/g, ""));
      return header.findIndex((value) => normalized.includes(value));
    };

    const idIndex = findColumn("channelid", "id");
    const urlIndex = findColumn("channelurl", "url", "link");
    const nameIndex = findColumn("channeltitle", "channelname", "title", "name");

    return body.map((values, index) => {
      if (!hasHeader) {
        const explicitUrl = values.find((value) => /youtube\.com\//i.test(value));
        const id = values.find((value) => CHANNEL_ID.test(clean(value)));
        const handle = values.find((value) => HANDLE.test(clean(value)));
        const urlLike = explicitUrl || id || handle || values.find((value) => canonicalChannelUrl(value));
        const name = values.find((value) => value !== explicitUrl && value !== id && value !== handle && !canonicalChannelUrl(value)) || "";
        return normalizeChannel({ channelUrl: urlLike, channelId: id, channelName: name }, index);
      }
      return normalizeChannel({
        channelId: idIndex >= 0 ? values[idIndex] : "",
        channelUrl: urlIndex >= 0 ? values[urlIndex] : "",
        channelName: nameIndex >= 0 ? values[nameIndex] : ""
      }, index);
    }).filter(Boolean);
  }

  function findChannelsDeep(value, found = [], depth = 0) {
    if (depth > 8 || value == null) return found;
    if (Array.isArray(value)) {
      for (const item of value) findChannelsDeep(item, found, depth + 1);
      return found;
    }
    if (typeof value === "object") {
      const normalized = normalizeChannel(value, found.length);
      if (normalized) found.push(normalized);
      for (const nested of Object.values(value)) {
        if (nested && (typeof nested === "object" || Array.isArray(nested))) {
          findChannelsDeep(nested, found, depth + 1);
        }
      }
    }
    return found;
  }

  function parseImportText(text, filename = "") {
    const input = clean(text);
    if (!input) return [];
    const lowerName = filename.toLowerCase();

    if (lowerName.endsWith(".json") || /^[\[{]/.test(input)) {
      try {
        const data = JSON.parse(input);
        const direct = Array.isArray(data) ? data : data.subscriptions || data.channels || data.items;
        return dedupeChannels(Array.isArray(direct) ? direct : findChannelsDeep(data));
      } catch (error) {
        if (lowerName.endsWith(".json")) throw new Error("This JSON file could not be read.");
      }
    }

    if (lowerName.endsWith(".csv") || input.split("\n")[0].includes(",")) {
      const parsed = dedupeChannels(rowsToChannels(parseCsv(input)));
      if (parsed.length) return parsed;
    }

    const matches = [];
    const tokenPattern = /(?:https?:\/\/)?(?:www\.|m\.)?youtube\.com\/(?:channel\/UC[\w-]{22}|@[\p{L}\p{N}_.-]+|(?:c|user)\/[^\s,;"<>]+)|\bUC[\w-]{22}\b|@[\p{L}\p{N}_.-]{3,}/giu;
    for (const match of input.matchAll(tokenPattern)) matches.push(match[0]);
    return dedupeChannels(matches);
  }

  function csvEscape(value) {
    const text = clean(value);
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }

  function channelsToCsv(channels) {
    const header = ["Channel Id", "Channel Url", "Channel Title"];
    const lines = dedupeChannels(channels).map((channel) => [
      channel.channelId || "",
      channel.channelUrl,
      channel.channelName
    ].map(csvEscape).join(","));
    return [header.join(","), ...lines].join("\r\n");
  }

  function channelsToJson(channels, meta = {}) {
    const normalized = dedupeChannels(channels);
    return JSON.stringify({
      version: "1.0",
      source: "Subflow",
      exportedAt: new Date().toISOString(),
      totalSubscriptions: normalized.length,
      ...meta,
      subscriptions: normalized
    }, null, 2);
  }

  function estimateDuration(count, settings) {
    const delay = Number(settings?.delayMs) || 2500;
    const batchSize = Math.max(1, Number(settings?.batchSize) || 25);
    const batchPause = Number(settings?.batchPauseMs) || 0;
    return Math.max(0, count * (delay + 1800) + Math.floor(Math.max(0, count - 1) / batchSize) * batchPause);
  }

  return {
    canonicalChannelUrl,
    channelIdFromUrl,
    channelKey,
    channelsToCsv,
    channelsToJson,
    dedupeChannels,
    estimateDuration,
    handleFromUrl,
    normalizeChannel,
    parseCsv,
    parseImportText,
    rowsToChannels
  };
});
