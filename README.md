# Subflow — YouTube Subscription Transfer

A polished Manifest V3 Chrome extension for moving YouTube subscriptions from one account to another, with **no API key, paywall, or artificial channel limit**.

Subflow scans the subscriptions visible to the signed-in source account, keeps the resulting list locally, and then uses YouTube's normal channel pages and Subscribe buttons on the destination account. It does not call a third-party service.

> **Important:** “No artificial limit” does not mean “no YouTube limit.” YouTube can temporarily slow or reject unusually rapid subscription activity. Subflow includes configurable pacing, batch rests, pause/resume, duplicate detection, and failed-channel retries to handle this responsibly.

## Features

- Unlimited subscription count (subject only to available local storage and YouTube's platform limits)
- One-click scan from YouTube's **All subscriptions** page
- Import one or several JSON, CSV, or TXT files and merge them automatically
- Direct Google Takeout ZIP and `subscriptions.csv` support
- **Account Guard** identifies and locks the destination account, then pauses if the account changes
- **Smart Preflight** compares source and destination before making changes
- Verified per-channel results and downloadable migration receipts
- Safe receipt-based rollback that touches only channels added by that migration
- Adaptive pacing, exponential slowdown, and a three-failure safety circuit breaker
- Subscription Time Machine snapshots with added/removed channel diffs
- Shareable `.subflow` Subscription Packs
- Select all, select none, search, and per-channel selection
- Safe, Balanced, Fast, and Custom pacing modes
- Persistent background job with pause, resume, cancel, and crash recovery
- Retry/download failed channels with detailed diagnostics
- Local activity history
- No analytics, account tokens, API keys, backend, or remote code
- Compact toolbar popup for everyday transfers
- Responsive full dashboard for channel selection, receipts, Time Machine, activity, and settings

## Install in Chrome

1. Download or clone this repository.
2. Open `chrome://extensions` in Chrome.
3. Enable **Developer mode** in the top-right corner.
4. Click **Load unpacked**.
5. Select this repository's root folder (the folder containing `manifest.json`).
6. Pin **Subflow** from Chrome's Extensions menu, then click its toolbar icon to open the transfer popup. Use the expand button for the full dashboard.

## Transfer subscriptions

1. Sign in to the **source/old account** on YouTube.
2. Open Subflow and click **Scan YouTube**. A background YouTube tab visits `youtube.com/feed/channels`, scrolls until every channel is loaded, and saves a local snapshot.
3. Open YouTube and switch to the **destination/new account**.
4. Return to Subflow and click **Verify active YouTube account**. Account Guard blocks the source account and locks the verified destination identity.
5. Run **Smart Preflight**. Subflow scans the destination, removes channels that are already subscribed, and shows the exact change plan.
6. Click **Start transfer**. Keep Subflow's generated YouTube work tab open until the job completes.
7. Download the verified receipt, retry exceptions, or use receipt-based rollback if you need to undo only the channels this migration added.

Subflow reuses one dedicated YouTube tab and invokes YouTube's normal Subscribe interface. You can use other tabs while the transfer is running.

## Import a backup

Drop one or more files onto the source card, or click **Browse files**. Supported inputs include:

- Subflow JSON backups
- JSON arrays/objects containing channel IDs, handles, or URLs
- Google Takeout ZIP files directly, or `subscriptions/subscriptions.csv`
- CSV files with `Channel Id`, `Channel Url`, and/or `Channel Title` columns
- Plain-text lists of channel IDs, handles, or channel URLs
- Shareable `.subflow` Subscription Packs

Duplicate channels are merged locally. Adding a file to an existing source merges it instead of discarding the current list.

## Data format

```json
{
  "version": "1.0",
  "source": "Subflow",
  "exportedAt": "2026-08-21T12:00:00.000Z",
  "totalSubscriptions": 2,
  "subscriptions": [
    {
      "channelId": "UCXuqSBlHAE6Xw-yeJA0Tunw",
      "channelName": "Linus Tech Tips",
      "channelHandle": "@LinusTechTips",
      "channelUrl": "https://www.youtube.com/channel/UCXuqSBlHAE6Xw-yeJA0Tunw",
      "thumbnailUrl": null,
      "subscriberCount": null
    }
  ]
}
```

## How it works

- `popup/` contains the compact toolbar workflow users see when they click the extension.
- `dashboard/` contains the full-page interface for advanced selection, logs, backups, activity, and settings.
- `background/service-worker.js` owns persistent scan/transfer state, work tabs, alarms, backups, and job recovery.
- `content/youtube.js` scans the YouTube subscriptions DOM and safely interacts with channel Subscribe buttons.
- `shared/core.js` normalizes, parses, deduplicates, and exports channel data.
- `chrome.storage.local` keeps lists, account fingerprints, preflight plans, jobs, receipts, Time Machine snapshots, settings, and history on the device.

The importer deliberately uses YouTube's visible UI instead of undocumented authenticated API requests. This is slower, but avoids collecting credentials or requiring a Google Cloud project.

## Development

The shipped extension has no runtime dependencies and no build step.

```bash
npm test       # parser and data-model tests
npm run check  # syntax checks plus tests
npm run package
```

`npm run package` creates `subflow-extension.zip` for manual testing or Chrome Web Store submission. The generated ZIP is intentionally ignored by Git.

## Permissions

| Permission | Why it is needed |
| --- | --- |
| `tabs` | Create and manage the dedicated YouTube scan/transfer tab and focus the dashboard. |
| `storage` | Save source lists, transfer progress, local backups, history, and settings. |
| `unlimitedStorage` | Avoid imposing an extension storage quota on very large local libraries/backups. |
| `alarms` | Recover a transfer if a YouTube navigation stalls or the MV3 worker sleeps. |
| `youtube.com` host access | Read the subscriptions page and operate the normal Subscribe button. |

See [PRIVACY.md](PRIVACY.md) for the complete privacy disclosure.

## Optional creator support

Subflow includes an optional **Buy me a coffee** integration for a public Ko-fi page. The button is hidden until a verified URL is added to `shared/support.js`, so an unfinished payment page is never shown to users. See [SUPPORT.md](SUPPORT.md) for the South Africa-compatible Ko-fi + PayPal setup, FNB withdrawal notes, safety rules, and the optional Paystack fallback.

Support is always voluntary and never unlocks or prioritizes extension functionality.

## Practical limitations

- You must keep the generated YouTube work tab open during a scan or transfer.
- The destination must be the account currently active on YouTube in the same Chrome profile.
- Removed, terminated, age-restricted, or otherwise unavailable channels can fail.
- YouTube UI changes may require selector updates.
- YouTube may apply temporary anti-abuse/rate limits. Use **Safe** mode or retry failures later.
- Subscription notification preferences and third-party folder/category metadata are not transferred.

Subflow does not bypass access controls, rate limits, or account restrictions.

## License

[MIT](LICENSE)
