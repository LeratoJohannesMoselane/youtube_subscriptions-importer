#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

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

function manifestFor(target) {
  const manifest = structuredClone(baseManifest);
  if (target === "firefox") {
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
    execFileSync("zip", ["-q", "-r", output, "."], { cwd: temp, stdio: "inherit" });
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
  const bundle = path.join(root, "subflow-all-browsers.zip");
  fs.rmSync(bundle, { force: true });
  execFileSync("zip", [
    "-q", "-j", bundle,
    path.join(root, "subflow-chrome.zip"),
    path.join(root, "subflow-edge.zip"),
    path.join(root, "subflow-firefox.zip"),
    path.join(root, "README.md")
  ], { cwd: root, stdio: "inherit" });
  console.log(`Created ${path.basename(bundle)} with all browser packages`);
}
