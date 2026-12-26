# RetroTube Downloader

An 8-bit / arcade-styled browser extension for downloading video, audio,
and subtitles from YouTube and hundreds of other sites. The extension
itself is just a UI — every actual download runs **locally on your own
computer**, driven by [yt-dlp](https://github.com/yt-dlp/yt-dlp) and
[ffmpeg](https://ffmpeg.org/), through a small Python "bridge" script.

```
Browser tab / on-page overlay  →  extension (popup or floating UI)  →  native messaging bridge  →  yt-dlp + ffmpeg  →  file on disk
```

No video/audio data ever goes anywhere except from the source site straight
to your own Downloads folder. The extension never uploads anything to a
third-party server, and it doesn't need one — it just tells your local
copy of yt-dlp what to fetch.

Works in **any Chromium-based browser**: Google Chrome, Chromium, Microsoft
Edge, Brave, Vivaldi, Opera, and others.

---

## Table of contents

1. [How it works](#how-it-works)
2. [Prerequisites](#prerequisites)
3. [Installation](#installation)
4. [Using the extension](#using-the-extension)
5. [Project structure](#project-structure)
6. [Configuration](#configuration)
7. [Troubleshooting](#troubleshooting)
8. [Uninstalling](#uninstalling)
9. [A note on responsible use](#a-note-on-responsible-use)

---

## How it works

Chrome (and every Chromium-based browser) has a built-in feature called
**[Native Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging)**
that lets an extension launch a program on your computer and exchange JSON
messages with it over stdin/stdout — no network server, no open ports.

This project has three pieces:

| Piece | What it does |
|---|---|
| `extension/` | The toolbar popup, on-page media detector & floating Shadow DOM controls, and the Settings page (`options.html`). |
| `native-host/retrotube_host.py` | A small Python script, launched by the browser, that receives commands from the extension and runs `yt-dlp` (which itself calls `ffmpeg` for merging/converting). |
| `native-host/install.py` | A one-time installer that registers the bridge script with your browser(s) so they're allowed to launch it. |

Because the bridge is a normal Python process running under your own user
account, it can write straight to your Downloads folder with no extra
permissions dance, and you can read every line of what it does.

---

## Prerequisites

You'll need all of the following installed **before** you install the
extension:

### 1. A Chromium-based browser
Chrome, Chromium, Edge, Brave, Vivaldi, or Opera — any recent version.

### 2. Python 3.9+
Check with:
```bash
python3 --version
```
- **Windows:** install from [python.org](https://www.python.org/downloads/) and make sure you tick **"Add python.exe to PATH"** during setup.
- **macOS:** `brew install python3` (or use python.org's installer).
- **Linux:** usually already installed; if not, `sudo apt install python3 python3-pip` (Debian/Ubuntu) or your distro's equivalent.

### 3. ffmpeg
yt-dlp uses ffmpeg to merge separate video/audio streams into one MP4,
transcode audio, and convert subtitle formats. Without it, you can still
probe videos, but downloads that need muxing/conversion will fail with a
clear error message telling you ffmpeg is missing.

- **Windows:** download a build from [gyan.dev](https://www.gyan.dev/ffmpeg/builds/) or `winget install Gyan.FFmpeg`, then add the `bin` folder to your PATH.
- **macOS:** `brew install ffmpeg`
- **Linux:** `sudo apt install ffmpeg` (Debian/Ubuntu), `sudo dnf install ffmpeg` (Fedora), `sudo pacman -S ffmpeg` (Arch), etc.

Verify it's on your PATH:
```bash
ffmpeg -version
```
If you'd rather not put ffmpeg on your PATH, you can instead set the
`RETROTUBE_FFMPEG_PATH` environment variable to the full path of the
`ffmpeg` executable (see [Configuration](#configuration)).

### 4. yt-dlp (installed via requirements.txt in the next section)

---

## Installation

### Step 1 — Get the files

Download or clone this project to a permanent location on your computer
(don't put it somewhere it might get deleted, like a Downloads or Temp
folder — the browser needs to find these files every time it starts).

### Step 2 — Install the Python dependencies

```bash
cd retrotube-downloader/native-host
pip install -r requirements.txt --break-system-packages   # or use a venv, see note below
```

> **Tip — using a virtual environment (recommended):**
> ```bash
> cd retrotube-downloader/native-host
> python3 -m venv venv
> source venv/bin/activate        # Windows: venv\Scripts\activate
> pip install -r requirements.txt
> ```
> If you use a venv, pass it to `install.py` in Step 4 with
> `--python /full/path/to/venv` (or `/full/path/to/venv/bin/python`),
> since the browser won't know to activate the venv for you.

### Step 3 — Load the unpacked extension

1. Open your browser and go to its extensions page:
   - Chrome: `chrome://extensions`
   - Edge: `edge://extensions`
   - Brave: `brave://extensions`
   - Vivaldi: `vivaldi://extensions`
   - Opera: `opera://extensions`
2. Turn on **Developer mode** (usually a toggle in the top-right corner).
3. Click **Load unpacked**.
4. Select the `retrotube-downloader/extension` folder.
5. The extension should appear with its cartridge icon. **Copy its ID** —
   it's the long string of letters shown on its card (e.g.
   `abcdefghijklmnopabcdefghijklmnop`). You'll need it in the next step.

### Step 4 — Register the native messaging bridge

Back in your terminal:

```bash
cd retrotube-downloader/native-host
python3 install.py <PASTE_YOUR_EXTENSION_ID_HERE>
```

This writes a small manifest telling your browser(s) "it's OK for this
extension to launch this exact script," and (on Windows) creates a couple
of registry entries pointing at it. It auto-detects and registers with
every supported Chromium-based browser it finds installed on your system.

If you used a virtual environment in Step 2, add `--python`:
```bash
python3 install.py <EXTENSION_ID> --python /full/path/to/venv            # venv directory
python3 install.py <EXTENSION_ID> --python /full/path/to/venv/bin/python # or the interpreter
```

On macOS and Linux this generates a tiny launcher, `native-host/retrotube_host.sh`,
that runs the bridge with exactly that interpreter, and registers *the
launcher* with your browser(s). The installer first checks that the
interpreter runs, is Python 3.9+, and has `yt-dlp`, and warns you (with the
exact `pip` command) if it doesn't. Re-run `install.py` any time to switch
interpreters; `install.py --uninstall` removes the launcher too. Don't move
the `native-host` folder or the venv afterwards without re-running it.

> **Note:** pass the venv's own `bin/python` path, not the resolved target of
> its symlink — Python only loads the venv's packages when started through the
> venv path. (Passing the venv directory, as above, handles this for you.)

When the bridge starts, the extension's log panel shows which interpreter
and yt-dlp version are actually in use.

### Step 5 — Restart your browser

Native messaging hosts are only read at browser startup, so **fully quit**
your browser (not just close the window) and reopen it.

### Step 6 — Verify

Open any YouTube video (or any page yt-dlp supports), click the RetroTube
Downloader icon, and check the small status LED next to the power switch
in the popup header:

- 🟢 **green** — connected, you're good to go.
- 🔴 **red** — the bridge isn't reachable yet; click **"Bridge not detected?
  Setup help"** at the bottom of the popup, or see
  [Troubleshooting](#troubleshooting) below.

---

## Using the extension

### Toolbar popup

1. Navigate to a video page (YouTube or any of the
   [hundreds of sites yt-dlp supports](https://github.com/yt-dlp/yt-dlp/blob/master/supportedsites.md)).
2. Click the RetroTube Downloader icon in your toolbar.
3. The popup automatically probes the current tab's URL and shows the
   title, thumbnail, and duration once yt-dlp reads the page.
4. Pick a tab:
   - **VIDEO** — choose a max resolution and output container (**MP4**,
     **MKV**, or **WEBM**), then click **Download MP4 / MKV / WEBM**.
     Video and audio are fetched separately at the best available quality
     up to your chosen height and muxed with ffmpeg. Defaults are loaded
     from your Settings page.
   - **AUDIO** — choose a container (MP3 / M4A / Opus / WAV) and a bitrate,
     click **Download Audio**. MP3/M4A/Opus files get the track's cover
     art embedded (WAV can't hold it). Bitrate notes: *Best available*
     means variable-bitrate quality (MP3 V0, typically ~220–260 kbps), not
     a fixed rate — pick **320 kbps** for constant 320. A bitrate only
     applies when the audio is re-encoded: it can't exceed what the site
     serves, and if the source already matches the chosen container it is
     saved as-is. Opus tops out at 256 kbps. The log tells you when either
     case applies.
   - **SUBS** — choose a language (manually-authored captions are listed
     separately from auto-generated ones) and a format (SRT / VTT / ASS),
     click **Download Subtitles**.
5. Watch the segmented progress bar and the system log at the bottom of
   the popup (active on-page downloads also appear in a compact tray in
   the popup). You can close the popup while a download runs — it keeps
   going in the background bridge process, and reopening the popup will
   show you where it's at.
6. **■ STOP** cancels the job outright, deletes whatever partial file it
   had written so far, and drops it from the bridge's memory. The button
   shows "STOPPING…" immediately; the actual cancellation usually lands
   within a second, though it can take a little longer if it arrives
   while yt-dlp is still resolving the video (before any bytes have
   started downloading) or mid-merge in the final ffmpeg step.
7. Click the **`⚙`** gear icon in the popup header at any time to open the
   full **Settings** page.
8. Finished files land in `~/Downloads/RetroTubeDownloader/` by default
   (configurable in Settings or via environment variable — see below).

### On-page media detection & floating controls

RetroTube Downloader does not depend solely on the top-level tab URL.
Whenever video, audio, or subtitles play on a web page — including
embedded `<iframe>` players, HLS (`.m3u8`) / DASH (`.mpd`) `blob:`
streams, direct HTML5 `<video>` / `<audio>` tags, `<track>` captions, and
hidden JavaScript `new Audio()` playback — RetroTube detects it
automatically:

- **Floating RetroTube button:** A small semi-transparent cartridge icon
  anchors inside the top-right (or top-left) corner of the playing media
  and stays accessible when paused. Hidden or detached background audio
  appears in a compact **bottom-right floating dock**.
- **3-tab floating dropdown (`VIDEO | AUDIO | SUBS`):** Clicking the
  floating icon opens a retro Shadow DOM dropdown that lazily probes the
  detected media on demand, lets you choose quality and format
  (`MP4`/`MKV`/`WEBM`, `MP3`/`M4A`/`OPUS`/`WAV` + bitrate, or
  `SRT`/`VTT`/`ASS` subtitles), switch between multiple sniffed streams on
  the page if present, hide the overlay on the current domain
  (**Hide on this site**), or jump straight to **Settings**.
- **Mini progress bar popup:** As soon as a download starts, a compact
  8-bit progress popup appears right above the media element (or audio
  dock) showing the stage, percentage, segmented progress bar, transfer
  speed, remaining time (**ETA**), and a **■ Stop** button. Multiple
  concurrent downloads (for example, Video + Subtitles at the same time)
  stack cleanly.

### Settings page (`options.html`)

Open **Settings** via the `⚙` icon in the popup header, the link inside
the on-page floating dropdown, or your browser's Extension Options page.
All changes save immediately and sync live across open tabs:

- **On-Page Media Detector:** Master on/off switch, toggle for the
  bottom-right hidden/background audio dock, icon corner position
  (`Top-Right` / `Top-Left`), and visibility mode (`Always visible while
  playing / paused` vs `Show only on hover`).
- **Excluded Sites (Blocklist):** Add or remove domains (and subdomains)
  where the on-page detector should stay completely dormant. Syncs live
  with the in-page **Hide on this site** action.
- **Authentication & Privacy:** Opt-in toggle to forward browser cookies
  for login-gated or HTTP 401/403 streams (**OFF by default**). When
  enabled, cookies for the active media domain are written to a restricted
  (`0600`) temporary local file strictly for the active job, never logged,
  and deleted immediately when the job finishes or fails.
- **Download Defaults & Bridge:** Default video format & quality, default
  audio format & bitrate, default subtitle format, optional custom
  download folder override, and concurrent fragments (`1`–`32`).
- **Appearance:** Choose between `System (Auto)`, `Arcade Cabinet (Dark)`,
  and `Handheld LCD (Light)` — synced live across the popup, Settings
  page, and on-page overlays.

**About playlists:** the extension asks yt-dlp whether the current URL is a
playlist rather than guessing from the URL shape, so it works on playlists
across every supported site — YouTube `?list=` links, but also Twitch channels
and past broadcasts, SoundCloud sets, Vimeo showcases, Bilibili collections,
and the rest. When yt-dlp reports a playlist, the **PLST** tab opens with the
entry list and a per-video queue; when it reports a single video, you stay on
the VIDEO/AUDIO/SUBS tabs as usual. (Some sites gate content behind a login or
geo-restriction that yt-dlp can't reach without cookies — that's a separate
yt-dlp configuration concern, not something this extension controls.)

**About the subtitle list:** only tracks that actually belong to the
video are shown. Manually-authored captions are always real. For
auto-generated captions, sites like YouTube can expose the same track
translated on-the-fly into 100+ languages — RetroTube Downloader keeps
only the video's own original auto-caption track and filters the rest
out, so the language dropdown stays short and relevant.

**About duplicated and stacked subtitle lines:** YouTube's raw
automatic captions are a "rolling captions" format — each cue
intentionally repeats part of the previous line and overlaps the next
cue's start, meant to be rendered as a smooth scroll by a player that
understands it. Naively converting that raw format straight to
SRT/VTT/ASS (which is what a lot of tools, and earlier versions of
this one, do) carries both the repetition and the overlap straight into
the file — visibly duplicated lines, and cues that pile up on screen
one on top of the next instead of clearing. RetroTube Downloader
instead requests the platform's own pre-deduplicated `srt` track as the
source whenever one is offered and converts from that, so the output
cues don't duplicate *or* stack. This depends on the site actually
offering a clean source format; it's confirmed reliable on YouTube, and
falls back gracefully (with those standard caveats) on sites that only
expose a rolling-style track.

**About filenames:** video and audio files are named
`<title> [id]_<quality>.<ext>` — e.g. `My Video [xyz123]_720p.mp4` or
`My Video [xyz123]_192k.mp3` — so you can tell which quality a file is
at a glance, and downloading the same video at two different qualities
never overwrites either one. Subtitle files use the plain
`<title> [id].<lang>.<ext>` base (no quality suffix, since a subtitle
track isn't tied to one quality, and no format tag either) so they
still share the video's core name for media players that auto-detect
subtitles sitting next to a video file. Downloading the same subtitle
in multiple formats (e.g. SRT then ASS) keeps every format as its own
file rather than the later one deleting the earlier one.

---

## Project structure

```
retrotube-downloader/
├── README.md
├── extension/
│   ├── manifest.json            Manifest V3 config, permissions & content scripts
│   ├── settings.js              Shared settings defaults, normalization & media URL classifier
│   ├── background.js            Native messaging bridge owner, webRequest sniffer & multi-job manager
│   ├── content_main_hook.js     Lightweight MAIN-world hook for detached JS Audio() playback
│   ├── content.js               On-page media detector & Shadow DOM floating controls / mini progress bar
│   ├── popup.html / .css / .js  Toolbar popup UI
│   ├── options.html / .css / .js  RetroTube Settings page
│   ├── help.html                In-extension troubleshooting page
│   ├── test_settings.mjs        Unit tests for settings & URL classification helpers
│   ├── icons/                   Extension icon (16/48/128px) + generator script
│   └── fonts/                   Bundled "Press Start 2P" pixel font (OFL licensed)
└── native-host/
    ├── retrotube_host.py        The bridge: reads commands, runs yt-dlp/ffmpeg & ephemeral cookies
    ├── test_retrotube_host.py   Unit tests for the Python bridge
    ├── install.py               Registers the bridge with your browser(s)
    └── requirements.txt         Python dependencies (yt-dlp)
```

---

## Configuration

Download folder and concurrent fragments can be configured directly in the
extension's **Settings** page (`options.html`). The bridge script also
reads optional environment variables as fallbacks (set them in your OS's
environment before the browser launches, since the browser is what
actually spawns the bridge process):

| Variable | Purpose | Default |
|---|---|---|
| `RETROTUBE_DOWNLOAD_DIR` | Where finished files are saved | `~/Downloads/RetroTubeDownloader` |
| `RETROTUBE_FFMPEG_PATH` | Full path to the `ffmpeg` executable, if it's not on your PATH | auto-detected via PATH |
| `RETROTUBE_CONCURRENT_FRAGMENTS` | Parallel fragments for HLS/DASH downloads (`1`–`32`) | `8` |

---

## Troubleshooting

**Status LED stays red / "Specified native messaging host not found"**
- Make sure you fully restarted the browser after running `install.py`.
- Double check the extension ID you passed to `install.py` matches the one
  currently shown on the extensions page — it changes if you move/reload
  the unpacked folder from a different path in some browsers.
- Re-run `install.py` — it prints exactly which files/registry keys it
  wrote, so you can confirm they exist.

**"yt-dlp is not installed for the interpreter in use (...)"**
- The message names the interpreter the browser is really using. Either
  install yt-dlp into it (`<that python> -m pip install -r requirements.txt`),
  or re-run `install.py --python /path/to/venv` to point the bridge at the
  environment that already has it.

**"ffmpeg was not found"**
- Install ffmpeg (see [Prerequisites](#prerequisites)) and make sure
  `ffmpeg -version` works in a fresh terminal, or set
  `RETROTUBE_FFMPEG_PATH`.

**Downloads fail for a specific site**
- yt-dlp updates frequently to keep up with site changes. Update it:
  ```bash
  pip install -U yt-dlp
  ```

**Windows: nothing happens at all**
- Confirm `native-host/retrotube_host.bat` and
  `native-host/com.retrotube.downloader.json` exist (created by
  `install.py`) and that the registry keys under
  `HKEY_CURRENT_USER\Software\Google\Chrome\NativeMessagingHosts\com.retrotube.downloader`
  (or the equivalent Edge/Brave path) point at that `.json` file.

---

## Uninstalling

1. Remove the extension from `chrome://extensions` (or the equivalent page).
2. Remove the native messaging registration:
   ```bash
   cd retrotube-downloader/native-host
   python3 install.py --uninstall
   ```
3. Delete the `retrotube-downloader` folder.

---

## A note on responsible use

This tool is a generic front end for yt-dlp — it doesn't circumvent DRM
and doesn't do anything yt-dlp itself can't already do from a terminal.
Please only download content you own, have permission to download, or
that's covered by the source site's terms and your local copyright law
(e.g. content you have the rights to, Creative Commons/public-domain
material, or your own uploads). Respect the terms of service of whatever
site you're downloading from.

---

## Credits

- [yt-dlp](https://github.com/yt-dlp/yt-dlp) — MIT-style Unlicense
- [FFmpeg](https://ffmpeg.org/) — LGPL/GPL, installed separately by the user
- "Press Start 2P" by Cody "CodeMan38" Boisclair — SIL Open Font License 1.1 (see `extension/fonts/OFL.txt`)
