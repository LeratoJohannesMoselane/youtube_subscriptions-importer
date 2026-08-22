# Subflow Privacy Policy

**Effective date:** August 21, 2026

Subflow is a local-first Chrome extension. It does not operate a backend service and does not collect, sell, transmit, or share personal data with the extension developer or any third party.

## Data Subflow handles

To provide subscription transfer functionality, Subflow processes:

- Public YouTube channel names, IDs, handles, URLs, thumbnails, and displayed subscriber counts from your subscriptions page
- Backup files that you explicitly select
- Your selected channel list, preflight comparison, verified transfer results, and rollback receipts
- The visible YouTube account name, handle, avatar URL, and a local account fingerprint used by Account Guard
- Local settings, Time Machine snapshots, Subscription Packs, and activity history
- The signed-in/signed-out state of the active YouTube session

Subflow does **not** read or store your Google password, authentication cookies, payment information, private messages, watch history, or OAuth tokens.

## Where data is stored

Subscription lists, backups, settings, progress, and activity history are stored in `chrome.storage.local` inside your Chrome profile. Exported backup files are saved only when you request a download. Subflow has no analytics SDK and no remote database.

Channel thumbnail images may be displayed from URLs supplied by YouTube or an imported file; loading such an image is a normal browser request to that image host. No subscription list is sent with that request.

## How YouTube is accessed

Subflow runs only on `youtube.com` pages. It reads the visible All subscriptions page and uses YouTube's normal channel-page Subscribe interface in a dedicated browser tab. Requests resulting from those actions go directly between your browser and YouTube under YouTube's own privacy policy and terms.

## Data retention and deletion

Data remains in local extension storage until you delete individual backups, clear history, clear the source list, remove the extension, or clear the extension's site data in Chrome. Subflow never creates a remote copy.

## Limited use

Any user data accessed by Subflow is used solely to provide the user-facing subscription backup and transfer features. It is not used for advertising, profiling, creditworthiness, or any unrelated purpose.

## Changes

Material changes to this policy will be documented in this repository and included with the extension update.

## Contact

For privacy questions, open an issue in this project's GitHub repository.
