# Chat Archive Reader (`WhatsApp-Chat-Backup-`)

**Read, search, and back up exported WhatsApp conversations in your browser. Open a chat export, reconnect any attachments you have, and download a portable archive you can reopen later. The app processes chat files on your device and requires no account.**

**[Open Chat Archive Reader](https://rishi5429.github.io/WhatsApp-Chat-Backup-/)** · [User guide](#user-guide) · [Privacy and storage](#privacy-and-storage) · [Run locally](#run-locally) · [Troubleshooting](#troubleshooting)

> **New here?** Choose **Try a demo** to explore a fictional conversation with sample attachments before opening your own files.

## What you can do

- **Read exports.** Open a WhatsApp `.txt` transcript or a `.zip` export containing a transcript and optional media. Review the date range, participants, message count, and import warnings before opening it.
- **Find messages.** Search text, sender names, and filenames. Filter by sender, date range, or attachment status. Use the date picker in the timeline to jump to a specific day.
- **Reconnect attachments.** Review automatic filename matches, resolve duplicates, or link files manually. Preview supported images, audio, and video. PDFs are available for download.
- **Keep a portable copy.** Download a `.chatarchive.zip` with the original transcript, linked files, and the conversation's **Me** setting. Restore it in Chat Archive Reader on another device or browser.
- **Reopen offline.** After the app finishes caching on a supported browser, you can reopen the reader offline if the browser retains the cache. The app caches its own files only.

## User guide

### 1. Export a chat from WhatsApp

| Where | What to do |
| --- | --- |
| Android | Open a conversation. Tap **⋮ → More → Export chat**. Choose **Without media** for a smaller file or **Include media** to export available attachments. Save the result somewhere you can access from your browser. |
| iPhone | Open a conversation. Tap the contact or group name, then **Export chat**. Choose the media option you want and use **Save to Files** if available. |

Menu wording can vary by WhatsApp version. An export can contain only part of a conversation or omit some attachments. See the [WhatsApp export guide](https://faq.whatsapp.com/1180414079177245/).

### 2. Import and review

1. Open Chat Archive Reader and select **Import .txt or .zip**, or drop the file into the drop area. If WhatsApp gave you a ZIP, you can open it directly.
2. If the ZIP contains more than one supported transcript, choose the conversation to preview.
3. Review the import preview. If the dates are ambiguous, choose **DMY** (day/month/year) or **MDY** (month/day/year) based on the original chat. Review any attachment matches marked **Needs review**.
4. Select **Open chat**. Use **Me** to identify your messages, **Search** to find content, and **Info** to revisit import details. On a narrow screen, use **Chats** to open the sidebar.

### 3. Link missing attachments

Open **Attachments** to find files that need attention. Use **Add files** to select several local files, or choose a file for an individual message. The app can link unique, exact filename matches automatically. Normalized filename matches, duplicate candidates, and replacements require review. If the transcript only says that media was omitted, you can link the original file manually if you still have it.

### 4. Download or restore a backup

1. With a chat open, select **Download backup** and confirm. Keep the `.chatarchive.zip` somewhere you can find it later.
2. To reopen it, select **Restore backup**, choose the archive, review the preview, and select **Restore chat**. This also works in a fresh browser profile.

The archive contains the original transcript and the attachments that were linked at download time. Missing files stay missing. Keep your original WhatsApp export and verify that the portable copy reopens before relying on it.

> **Backups are unencrypted.** Anyone who gets a copy of your `.chatarchive.zip` can read the transcript and access the included attachments. Store it in a location you control. Restore opens the archive in **Chat Archive Reader** only. Use WhatsApp's own backup or transfer feature to move a live WhatsApp chat history.

## Privacy and storage

The app reads selected files, extracts ZIP contents, builds the search index, matches attachments, and creates backups in the browser. It has no account, upload API, analytics, or remote link previews. Message URLs are shown as text with a **Copy** button. The hosted site still makes ordinary requests for its own app files. GitHub Pages logs visitors' IP addresses for security. See [GitHub Pages data collection](https://docs.github.com/en/pages/getting-started-with-github-pages/what-is-github-pages#data-collection).

| Where you open the app | What happens to your chat |
| --- | --- |
| Public `github.io` site | Chats stay in the current session. Browser-local saving is disabled on the shared GitHub Pages origin. Download a backup before closing or refreshing the tab if you want to keep the imported chat or your changes. |
| Local launcher or a dedicated HTTPS origin | Chats still start in session-only mode. Choose **Save on this device** to store the chat and linked files in the current browser profile using IndexedDB. Use **Saved chats** to reopen or delete individual chats, or **Clear all local data** to remove all app saves in that profile and origin. |
| Downloaded `.chatarchive.zip` | The file stays wherever you saved it. Clearing browser data cannot remove files you already downloaded. |

Browser saves are tied to the browser profile and site address, including the port for a local server. They can disappear when you clear site data or the browser reclaims storage. Treat a verified portable backup as your durable copy. See [browser storage and eviction](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria).

### Supported files and limits

| Input | Supported use |
| --- | --- |
| WhatsApp `.txt` export | Read the transcript. Add media separately if you have it. |
| WhatsApp `.zip` export | Read a supported transcript and match available media. Use a standard, unencrypted ZIP. |
| `.chatarchive.zip` | Restore a portable backup created by this app. |

The importer limits ZIP files to **250 MiB on disk**, **512 MiB total expanded data**, **150 MiB per expanded ZIP entry**, **64 MiB per transcript**, and **5,000 ZIP entries**. Large chats can still be slow on memory-constrained devices. Encrypted and damaged ZIPs are rejected. Use a current browser, and try a smaller or text-only export if your device runs out of memory.

## Run locally

**Requirements** — Python 3.10 or newer and a current browser. The launcher uses the Python standard library. Once you have the project files, you can run it without internet access.

1. On the [repository page](https://github.com/rishi5429/WhatsApp-Chat-Backup-), choose **Code → Download ZIP**, then extract the folder. If you use Git, you can also clone it.

   ```bash
   git clone https://github.com/rishi5429/WhatsApp-Chat-Backup-.git
   cd WhatsApp-Chat-Backup-
   ```

2. Open a terminal in the folder containing `server.py` and start the local launcher.

   **Windows PowerShell**

   ```powershell
   py server.py
   ```

   **macOS or Linux**

   ```bash
   python3 server.py
   ```

3. Open <http://127.0.0.1:8000/>. Keep the terminal open while you use the reader. Press `Ctrl+C` when you're done.

If port `8000` is in use, add `--port 8080` to your launch command and open `http://127.0.0.1:8080/`. The launcher serves the frontend on your own device over loopback. The browser still does the chat processing.

## Troubleshooting

| What you see | What to try |
| --- | --- |
| ZIP import fails or says no transcript was found | Export the chat again from WhatsApp and check that the ZIP contains the `.txt` transcript. For a `.chatarchive.zip` made by this app, use **Restore backup**. |
| Dates look reversed | Reimport and select the date order that matches the original export when the date-order prompt appears. |
| An attachment is missing or has no preview | Link the original with **Add files** or from the attachment's card. Some formats, including PDF, are download-only. Browser support for audio and video varies by format. |
| The save button is unavailable on the live site | Use **Download backup** on `github.io`, or run the local launcher for optional browser saves. |
| A saved chat disappeared | Reopen the same browser profile and the same site address and port. If browser storage was removed, restore a downloaded archive or reimport the original export. |
| The local page does not open | Check that the launcher is running and that the browser URL matches the address printed in the terminal. |
| The hosted page shows this README | In **Settings → Pages**, select **GitHub Actions**, then run the repository's **Deploy Chat Archive Reader to GitHub Pages** workflow on `main`. |

## Development and deployment

The frontend uses HTML, CSS, and JavaScript modules. A Web Worker handles ZIP processing and backup operations. A service worker caches the app files. The project serves its ZIP dependency, [fflate](https://github.com/101arrowz/fflate), from the repository.

| Path | Contents |
| --- | --- |
| [`web/`](web/) | Frontend, parser, attachment handling, storage, Web Worker, service worker, and bundled dependencies |
| [`server.py`](server.py) | Loopback-only static launcher for local use |
| [`tests/`](tests/) | Python server tests, JavaScript core tests, and a Playwright browser suite |
| [`fixtures/`](fixtures/) | Synthetic chats and attachments for testing |
| [`.github/workflows/deploy-pages.yml`](.github/workflows/deploy-pages.yml) | Verification and GitHub Pages deployment |

### Run tests

The workflows use Python 3.12 and Node.js 22. Run the following commands from the repository root.

```bash
python3 -m unittest discover -s tests -p "test_server.py" -v
node --test tests/test_core.mjs
```

The separate browser suite currently expects Linux, Google Chrome at `/usr/bin/google-chrome`, OpenSSL on `PATH`, and the Python Playwright package. With those prerequisites installed, run `python3 tests/test_browser_e2e.py`.

### Publish to GitHub Pages

1. In **Settings → Pages → Build and deployment**, set **Source** to **GitHub Actions**.
2. Push to `main` or manually run **Deploy Chat Archive Reader to GitHub Pages** from the **Actions** tab.
3. Wait for the `verify` and `deploy` jobs to pass. Open the deployment URL and check that the reader opens at the site root and **Try a demo** works.

The workflow publishes the contents of `web/`, with `index.html` at the root of the deployed site. Keep asset paths relative so the app works from a GitHub Pages repository subpath. If you enable browser saves on a custom HTTPS domain, dedicate the origin to this app. Browser storage is shared by origin across paths.

## Support, disclaimer, and license

Use [GitHub Issues](https://github.com/rishi5429/WhatsApp-Chat-Backup-/issues) to report a problem or suggest an improvement. Include your browser, operating system, file type, and steps to reproduce. Use the demo or a synthetic example in reports, pull requests, tests, and screenshots. Keep real chats, names, phone numbers, and attachments out of the public repository.

Chat Archive Reader is an independent project and is unaffiliated with WhatsApp or Meta. It can only display content present in a supported export and link files you supply. WhatsApp versions and locales can change which messages and attachments appear in an export and how dates are formatted. Verify important chats against the original and keep a separate copy. Only process conversations you have permission to retain or share.

The repository currently has no project-wide license file. The bundled fflate library is distributed under its [included license](web/vendor/fflate.LICENSE.txt).
