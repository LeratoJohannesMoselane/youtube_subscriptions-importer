"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Core = require("../shared/core.js");

const ID_ONE = "UCXuqSBlHAE6Xw-yeJA0Tunw";
const ID_TWO = "UC295-Dw_tDNtZXFeAPAW6Aw";

test("canonicalChannelUrl accepts channel IDs, handles, and supported YouTube URLs", () => {
  assert.equal(Core.canonicalChannelUrl(ID_ONE), `https://www.youtube.com/channel/${ID_ONE}`);
  assert.equal(Core.canonicalChannelUrl("@LinusTechTips"), "https://www.youtube.com/@LinusTechTips");
  assert.equal(Core.canonicalChannelUrl("https://m.youtube.com/@mkbhd/videos?view=0"), "https://www.youtube.com/@mkbhd");
  assert.equal(Core.canonicalChannelUrl("youtube.com/channel/UC295-Dw_tDNtZXFeAPAW6Aw"), `https://www.youtube.com/channel/${ID_TWO}`);
  assert.equal(Core.canonicalChannelUrl("https://www.youtube.com/%40日本語チャンネル"), "https://www.youtube.com/@日本語チャンネル");
  assert.equal(Core.canonicalChannelUrl("https://example.com/@not-youtube"), null);
  assert.equal(Core.canonicalChannelUrl("https://youtu.be/video-id"), null);
});

test("parseImportText reads Subflow-style JSON and deduplicates channels", () => {
  const input = JSON.stringify({
    subscriptions: [
      { channelId: ID_ONE, channelName: "LTT", channelUrl: `https://youtube.com/channel/${ID_ONE}` },
      { channelId: ID_ONE, channelName: "Duplicate" },
      { channelHandle: "@mkbhd", channelName: "MKBHD" }
    ]
  });
  const channels = Core.parseImportText(input, "backup.json");
  assert.equal(channels.length, 2);
  assert.equal(channels[0].channelName, "LTT");
  assert.equal(channels[1].channelUrl, "https://www.youtube.com/@mkbhd");
});

test("parseImportText reads Google Takeout subscriptions.csv", () => {
  const csv = [
    "Channel Id,Channel Url,Channel Title",
    `${ID_ONE},http://www.youtube.com/channel/${ID_ONE},Linus Tech Tips`,
    `${ID_TWO},http://www.youtube.com/channel/${ID_TWO},5-Minute Crafts`
  ].join("\r\n");
  const channels = Core.parseImportText(csv, "subscriptions.csv");
  assert.equal(channels.length, 2);
  assert.deepEqual(channels.map((channel) => channel.channelName), ["Linus Tech Tips", "5-Minute Crafts"]);
  assert.equal(channels[1].channelId, ID_TWO);
});

test("CSV parser preserves quoted commas, quotes, and line breaks", () => {
  const rows = Core.parseCsv('Channel Id,Channel Url,Channel Title\n"UCXuqSBlHAE6Xw-yeJA0Tunw","https://youtube.com/@demo","A, ""quoted"" name"');
  assert.equal(rows.length, 2);
  assert.equal(rows[1][2], 'A, "quoted" name');
});

test("plain text parser accepts an unlimited newline list and ignores video URLs", () => {
  const channels = Core.parseImportText([
    "https://www.youtube.com/@one",
    "@two_channel",
    ID_TWO,
    "https://www.youtube.com/watch?v=abc123"
  ].join("\n"), "channels.txt");
  assert.equal(channels.length, 3);
  assert.deepEqual(channels.map((channel) => channel.channelUrl), [
    "https://www.youtube.com/@one",
    "https://www.youtube.com/@two_channel",
    `https://www.youtube.com/channel/${ID_TWO}`
  ]);
});

test("CSV and JSON exporters remain import-compatible", () => {
  const source = [
    { channelId: ID_ONE, channelName: "Linus, Tech Tips" },
    { channelUrl: "https://www.youtube.com/@mkbhd", channelName: "MKBHD" }
  ];
  const csvRoundTrip = Core.parseImportText(Core.channelsToCsv(source), "out.csv");
  const jsonRoundTrip = Core.parseImportText(Core.channelsToJson(source), "out.json");
  assert.equal(csvRoundTrip.length, 2);
  assert.equal(jsonRoundTrip.length, 2);
  assert.equal(csvRoundTrip[0].channelName, "Linus, Tech Tips");
});

test("Subflow packs are shareable and remain import-compatible", () => {
  const pack = Core.channelsToPack([
    { channelId: ID_ONE, channelName: "LTT" },
    { channelUrl: "https://www.youtube.com/@mkbhd", channelName: "MKBHD" }
  ], { title: "Tech essentials", description: "A test collection" });
  const data = JSON.parse(pack);
  assert.equal(data.format, "subflow-pack");
  assert.equal(data.title, "Tech essentials");
  assert.equal(Core.parseImportText(pack, "tech.subflow").length, 2);
});

function storedZip(filename, text) {
  const name = Buffer.from(filename);
  const data = Buffer.from(text);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 8);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0, 10);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE(0, 42);
  const centralOffset = local.length + name.length + data.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length + name.length, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  return Buffer.concat([local, name, data, central, name, eocd]);
}

test("Google Takeout ZIP extraction finds nested subscriptions.csv", async () => {
  const csv = `Channel Id,Channel Url,Channel Title\n${ID_ONE},https://www.youtube.com/channel/${ID_ONE},Linus Tech Tips`;
  const zip = storedZip("Takeout/YouTube and YouTube Music/subscriptions/subscriptions.csv", csv);
  const extracted = await Core.extractTakeoutSubscriptionsZip(zip);
  const channels = Core.parseImportText(extracted, "subscriptions.csv");
  assert.equal(channels.length, 1);
  assert.equal(channels[0].channelId, ID_ONE);
});

test("duration estimate includes per-channel delay, page load time, and batch pauses", () => {
  assert.equal(Core.estimateDuration(50, { delayMs: 2500, batchSize: 25, batchPauseMs: 15000 }), 230000);
  assert.equal(Core.estimateDuration(0, {}), 0);
});
