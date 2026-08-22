# Browser packaging and publishing

Subflow 1.3 uses one codebase with browser-specific packages.

## Compatibility architecture

- Runtime code selects `globalThis.browser` in Firefox and `globalThis.chrome` in Chromium browsers.
- Chrome and Edge run `background/service-worker.js` as an MV3 service worker.
- Firefox loads `shared/core.js` and `background/service-worker.js` as ordered MV3 event-page scripts.
- All job state is persisted in `storage.local`, so service-worker or event-page suspension does not lose a transfer.
- No browser package contains remote code.

## Build

```bash
npm run check
npm run package
```

Outputs:

| Package | Store / browser |
| --- | --- |
| `subflow-chrome.zip` | Chrome Web Store |
| `subflow-edge.zip` | Microsoft Edge Add-ons |
| `subflow-firefox.zip` | Mozilla Add-ons (AMO) |
| `subflow-all-browsers.zip` | Convenience bundle; do not submit this nested ZIP to a store |

## Firefox

The generated Firefox manifest:

- Requires Firefox 142 or newer.
- Uses `background.scripts` because Firefox does not run MV3 extension backgrounds as service workers.
- Declares YouTube under `optional_host_permissions`, because Firefox MV3 requires users to opt into site access.
- Shows an in-product **Allow YouTube access** gate and requests only the two declared YouTube origins from a user gesture.
- Refreshes existing YouTube tabs after permission is granted so the content script connects immediately.
- Retries Firefox's `document_idle` message-listener race for five seconds and uses an idempotent `scripting.executeScript` fallback if the declarative content bridge is still missing.
- Uses a stable Gecko add-on ID: `subflow@leratojohannesmoselane.github.io`.
- Declares `data_collection_permissions.required: ["none"]` because Subflow does not transmit user data outside the local browser.

Validate before submitting on macOS/Linux:

```bash
rm -rf /tmp/subflow-firefox
mkdir /tmp/subflow-firefox
unzip -q subflow-firefox.zip -d /tmp/subflow-firefox
npx web-ext lint --source-dir /tmp/subflow-firefox
```

Or in Windows PowerShell:

```powershell
Remove-Item .\firefox-build -Recurse -Force -ErrorAction SilentlyContinue
Expand-Archive .\subflow-firefox.zip .\firefox-build
npx web-ext lint --source-dir .\firefox-build
```

For local testing, extract the package and load its `manifest.json` from `about:debugging#/runtime/this-firefox`. AMO signing is required for normal persistent installation in release Firefox.

## Microsoft Edge

Edge is Chromium-based and uses the same MV3 service-worker APIs as Chrome. A dedicated package is generated so its store metadata can evolve independently.

Test by extracting `subflow-edge.zip`, opening `edge://extensions`, enabling Developer mode, and choosing **Load unpacked**.

Submit `subflow-edge.zip` through Microsoft Partner Center. Use the same privacy policy, screenshots, permission explanations, and product identity as the Chrome listing.

## Release checklist

- Run `npm run check`.
- Build all packages with `npm run package`.
- Confirm all manifests have the same version.
- Run the latest `web-ext lint` against the Firefox package.
- Smoke-test popup opening, source scanning, account verification, preflight, one successful subscription, pause/resume, failure logs, and receipt download in each browser.
- Verify the optional Ko-fi link is either a working public URL or remains empty and hidden.
- Never submit `subflow-all-browsers.zip` directly to a browser store.
