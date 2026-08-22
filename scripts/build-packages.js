#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");

const root = path.resolve(__dirname, "..");
const baseManifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
const runtimeEntries = [
  "background",
  "content",
  "dashboard",
  "popup",
  "icons",
  "shared",
  "LICENSE",
  "PRIVACY.md",
  "SUPPORT.md"
];

// A dependency-free ZIP writer keeps packaging portable across Windows,
// macOS, and Linux. It uses the standard DEFLATE method and UTF-8 filenames.
const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) value = (value & 1) ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date) {
  const year = Math.max(1980, date.getFullYear());
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  };
}

function filesBelow(directory, prefix = "") {
  const output = [];
  const names = fs.readdirSync(directory).sort();
  for (const name of names) {
    const absolute = path.join(directory, name);
    const relative = prefix ? `${prefix}/${name}` : name;
    const stat = fs.statSync(absolute);
    if (stat.isDirectory()) output.push(...filesBelow(absolute, relative));
    else if (stat.isFile()) output.push({ absolute, relative: relative.replace(/\\/g, "/"), stat });
  }
  return output;
}

function writeZip(sourceDirectory, outputPath) {
  const localParts = [];
  const centralParts = [];
  let localOffset = 0;
  for (const file of filesBelow(sourceDirectory)) {
    const data = fs.readFileSync(file.absolute);
    const compressed = zlib.deflateRawSync(data, { level: 9 });
    const name = Buffer.from(file.relative, "utf8");
    const checksum = crc32(data);
    const stamp = dosDateTime(file.stat.mtime);
    const flags = 0x0800; // UTF-8 filename

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(stamp.time, 10);
    local.writeUInt16LE(stamp.date, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(stamp.time, 12);
    central.writeUInt16LE(stamp.date, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(localOffset, 42);
    centralParts.push(central, name);
    localOffset += local.length + name.length + compressed.length;
  }

  const centralData = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  const fileCount = centralParts.length / 2;
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(fileCount, 8);
  end.writeUInt16LE(fileCount, 10);
  end.writeUInt32LE(centralData.length, 12);
  end.writeUInt32LE(localOffset, 16);
  end.writeUInt16LE(0, 20);
  fs.writeFileSync(outputPath, Buffer.concat([...localParts, centralData, end]));
}

function manifestFor(target) {
  const manifest = JSON.parse(JSON.stringify(baseManifest));
  if (target === "firefox") {
    // Firefox MV3 host access is opt-in. Declaring YouTube as optional lets the
    // popup request it from an explicit user gesture and provide clear UX.
    manifest.optional_host_permissions = [...manifest.host_permissions];
    delete manifest.host_permissions;
    if (!manifest.permissions.includes("scripting")) manifest.permissions.push("scripting");
    manifest.background = {
      scripts: ["shared/core.js", "background/service-worker.js"],
      type: "classic"
    };
    manifest.browser_specific_settings = {
      gecko: {
        id: "subflow@leratojohannesmoselane.github.io",
        strict_min_version: "142.0",
        data_collection_permissions: {
          required: ["none"]
        }
      }
    };
  }
  if (target === "edge") {
    manifest.description = "Move and verify any number of YouTube subscriptions between accounts with Account Guard and Smart Preflight.";
  }
  return manifest;
}

function build(target) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), `subflow-${target}-`));
  try {
    for (const entry of runtimeEntries) {
      fs.cpSync(path.join(root, entry), path.join(temp, entry), { recursive: true });
    }
    fs.writeFileSync(path.join(temp, "manifest.json"), `${JSON.stringify(manifestFor(target), null, 2)}\n`);
    const output = path.join(root, `subflow-${target}.zip`);
    fs.rmSync(output, { force: true });
    writeZip(temp, output);
    const size = fs.statSync(output).size;
    console.log(`Created ${path.basename(output)} (${Math.ceil(size / 1024)} KB)`);
    if (target === "chrome") fs.copyFileSync(output, path.join(root, "subflow-extension.zip"));
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

const requested = process.argv.slice(2);
const targets = requested.length ? requested : ["chrome", "edge", "firefox"];
for (const target of targets) {
  if (!["chrome", "edge", "firefox"].includes(target)) {
    console.error(`Unknown target: ${target}`);
    process.exitCode = 1;
    continue;
  }
  build(target);
}

if (!requested.length && !process.exitCode) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "subflow-all-browsers-"));
  try {
    for (const name of ["subflow-chrome.zip", "subflow-edge.zip", "subflow-firefox.zip", "README.md"]) {
      fs.copyFileSync(path.join(root, name), path.join(temp, name));
    }
    const bundle = path.join(root, "subflow-all-browsers.zip");
    fs.rmSync(bundle, { force: true });
    writeZip(temp, bundle);
    console.log(`Created ${path.basename(bundle)} with all browser packages`);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
