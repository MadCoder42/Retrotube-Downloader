#!/usr/bin/env python3
"""
retrotube_host.py
=======================================================================
Native Messaging bridge between the "RetroTube Downloader" browser
extension and yt-dlp / ffmpeg running on the local machine.

This process is launched *by the browser itself* (never run it as a
long-lived server, and never expose it on a network socket) whenever
the extension calls chrome.runtime.connectNative(). Communication
happens exclusively over stdin/stdout using Chrome's Native Messaging
framing: a 4-byte little-endian length prefix followed by a UTF-8 JSON
payload, in both directions.

    extension  <-- JSON over stdio -->  this script  -->  yt-dlp/ffmpeg

IMPORTANT: stdout is reserved *exclusively* for framed protocol
messages written by send_message(). Anything else that writes raw text
to stdout (e.g. yt-dlp's own console progress bar) will corrupt the
byte stream and the browser will kill the connection with "Error when
communicating with the native messaging host." This is why every
yt-dlp options dict below sets noprogress/logtostderr/quiet and why we
never use print(). Diagnostic text goes to stderr instead.

Supported "action" values coming from the extension:

    probe             -> extract_info(), returns available qualities,
                          subtitle languages, thumbnail, etc.
    download_video    -> downloads + muxes an MP4 at the requested
                          max height.
    download_audio    -> extracts audio at the requested codec/quality.
    download_subtitle -> downloads (and, if needed, converts) a
                          subtitle track in the requested format.
    cancel_job        -> stops a job, deletes any partial file(s) it
                          had written, and drops it from memory.

Downloads run on their own background thread so the main loop stays
free to accept cancel messages (and new probes) while a transfer is in
progress. Every response is tagged with the same "id" the request
carried, and "type" is one of:
    info | progress | finished | error | cancelled | log
=======================================================================
"""

import json
import os
import re
import shutil
import struct
import sys
import threading
import traceback
from pathlib import Path

try:
    import yt_dlp
    from yt_dlp.utils import DownloadCancelled
except ImportError:
    yt_dlp = None
    class DownloadCancelled(Exception):
        pass

# --------------------------------------------------------------------
# Configuration
# --------------------------------------------------------------------

# Where finished files are written. Override with the RETROTUBE_DOWNLOAD_DIR
# environment variable if you'd like them somewhere else.
DOWNLOAD_DIR = Path(
    os.environ.get("RETROTUBE_DOWNLOAD_DIR")
    or (Path.home() / "Downloads" / "RetroTubeDownloader")
)
DOWNLOAD_DIR.mkdir(parents=True, exist_ok=True)

# Output filename template. ".150B" caps the title at 150 bytes so we
# don't blow past filesystem filename limits on long video titles.
OUTTMPL = str(DOWNLOAD_DIR / "%(title).150B [%(id)s].%(ext)s")

ANSI_RE = re.compile(r"\x1b\[[0-9;]*m")

LANG_NAMES = {
    "en": "English", "es": "Spanish", "fr": "French", "de": "German",
    "it": "Italian", "pt": "Portuguese", "ru": "Russian", "ja": "Japanese",
    "ko": "Korean", "zh": "Chinese", "ar": "Arabic", "hi": "Hindi",
    "nl": "Dutch", "pl": "Polish", "tr": "Turkish", "vi": "Vietnamese",
    "id": "Indonesian", "th": "Thai", "sv": "Swedish", "uk": "Ukrainian",
}


# --------------------------------------------------------------------
# Native Messaging framing
# --------------------------------------------------------------------

# Guards stdout so the main thread (log/error messages) and download
# worker threads (progress/finished/cancelled messages) never
# interleave their writes and corrupt the frame stream.
STDOUT_LOCK = threading.Lock()


def read_message():
    raw_length = sys.stdin.buffer.read(4)
    if len(raw_length) == 0:
        sys.exit(0)  # browser closed the pipe -> exit quietly
    length = struct.unpack("<I", raw_length)[0]
    data = sys.stdin.buffer.read(length)
    return json.loads(data.decode("utf-8"))


def send_message(message: dict):
    encoded = json.dumps(message).encode("utf-8")
    with STDOUT_LOCK:
        sys.stdout.buffer.write(struct.pack("<I", len(encoded)))
        sys.stdout.buffer.write(encoded)
        sys.stdout.buffer.flush()


def send_log(text: str):
    send_message({"type": "log", "message": text})


def send_error(req_id, message):
    send_message({"id": req_id, "type": "error", "message": message})


# --------------------------------------------------------------------
# Job registry (backs Stop / cancel)
# --------------------------------------------------------------------

# id -> {"cancel_event": Event, "tmp_files": set(), "stage": str}
ACTIVE_JOBS = {}
ACTIVE_JOBS_LOCK = threading.Lock()


def register_job(req_id, stage):
    job = {"cancel_event": threading.Event(), "tmp_files": set(), "stage": stage}
    with ACTIVE_JOBS_LOCK:
        ACTIVE_JOBS[req_id] = job
    return job


def unregister_job(req_id):
    """Drops the job from memory. Called once the worker thread is done,
    whether it finished, errored, or was cancelled."""
    with ACTIVE_JOBS_LOCK:
        ACTIVE_JOBS.pop(req_id, None)


def get_job(req_id):
    with ACTIVE_JOBS_LOCK:
        return ACTIVE_JOBS.get(req_id)


def cleanup_job_files(job):
    """Best-effort removal of any partially-downloaded file(s) left
    behind by a cancelled job, including yt-dlp's .part/.ytdl sidecars."""
    for path in job.get("tmp_files", ()):
        for candidate in (path, f"{path}.part", f"{path}.ytdl"):
            try:
                if candidate and os.path.exists(candidate):
                    os.remove(candidate)
            except OSError:
                pass


# --------------------------------------------------------------------
# Helpers
# --------------------------------------------------------------------

def find_ffmpeg():
    """Locate ffmpeg: env override first, then PATH."""
    override = os.environ.get("RETROTUBE_FFMPEG_PATH")
    if override and Path(override).exists():
        return override
    return shutil.which("ffmpeg")  # may be None; yt-dlp will error clearly if so


def strip_ansi(s):
    return ANSI_RE.sub("", s) if isinstance(s, str) else s


def lang_display_name(code):
    base = code.split("-")[0].lower()
    return LANG_NAMES.get(base, code)


def base_opts(job):
    ffmpeg_loc = find_ffmpeg()
    opts = {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        # These three all matter for keeping stdout clean (see module
        # docstring): without them yt-dlp writes its own progress bar
        # and status text straight to stdout, corrupting the Native
        # Messaging frame stream and killing the connection mid-download.
        "noprogress": True,
        "logtostderr": True,
        "outtmpl": OUTTMPL,
        # Also checked here: this is the earliest hook yt-dlp calls
        # after extraction finishes and before the actual download
        # starts, so a Stop click that lands during the (sometimes
        # slow) extraction phase still takes effect right away instead
        # of waiting for the first progress tick.
        "match_filter": make_cancel_check(job),
    }
    if ffmpeg_loc:
        opts["ffmpeg_location"] = ffmpeg_loc
    return opts, ffmpeg_loc


def make_cancel_check(job):
    def check(info_dict, *, incomplete=False):
        if job["cancel_event"].is_set():
            raise DownloadCancelled("Download cancelled by user.")
        return None  # None = proceed normally
    return check


def make_progress_hook(req_id, stage, job):
    def hook(d):
        # Track whatever file yt-dlp is currently writing, so a cancel
        # can clean it up afterwards.
        tmp = d.get("tmpfilename") or d.get("filename")
        if tmp:
            job["tmp_files"].add(tmp)

        if job["cancel_event"].is_set():
            raise DownloadCancelled("Download cancelled by user.")

        status = d.get("status")
        if status == "downloading":
            total = d.get("total_bytes") or d.get("total_bytes_estimate")
            downloaded = d.get("downloaded_bytes") or 0
            percent = (downloaded / total * 100) if total else None
            send_message({
                "id": req_id,
                "type": "progress",
                "status": "downloading",
                "stage": stage,
                "percent": percent,
                "speed": strip_ansi(d.get("_speed_str", "")).strip() or None,
                "eta": d.get("eta"),
            })
        elif status == "finished":
            send_message({
                "id": req_id,
                "type": "progress",
                "status": "processing",
                "stage": "finalizing",
                "percent": 100,
                "speed": None,
                "eta": None,
            })
        elif status == "error":
            send_message({"id": req_id, "type": "error", "message": "yt-dlp reported a download error"})
    return hook


def make_postprocessor_hook(req_id, job):
    def hook(d):
        if job["cancel_event"].is_set():
            raise DownloadCancelled("Download cancelled by user.")
        if d.get("status") == "started":
            send_message({
                "id": req_id,
                "type": "progress",
                "status": "processing",
                "stage": d.get("postprocessor", "post-processing"),
                "percent": 100,
                "speed": None,
                "eta": None,
            })
    return hook


def require_ytdlp(req_id):
    if yt_dlp is None:
        send_error(
            req_id,
            "yt-dlp is not installed in this Python environment. "
            "Run: pip install -r requirements.txt",
        )
        return False
    return True


def run_job_in_thread(req_id, target):
    """Wraps a worker function so DownloadCancelled -> cleanup + a
    'cancelled' message, any other exception -> a normal error, and
    either way the job is dropped from memory when it's done."""
    def runner():
        job = get_job(req_id)
        try:
            target()
        except DownloadCancelled:
            if job:
                cleanup_job_files(job)
            send_message({"id": req_id, "type": "cancelled", "message": "Download cancelled and cleaned up."})
        except Exception as e:
            if job and job["cancel_event"].is_set():
                # A cancel raced with some other error (e.g. a network
                # exception from the still-open connection) -- treat it
                # as a cancellation, not a failure, and still clean up.
                cleanup_job_files(job)
                send_message({"id": req_id, "type": "cancelled", "message": "Download cancelled and cleaned up."})
            else:
                send_error(req_id, f"{e}")
        finally:
            unregister_job(req_id)

    t = threading.Thread(target=runner, daemon=True)
    t.start()


# --------------------------------------------------------------------
# Subtitle filtering
# --------------------------------------------------------------------

def collect_subtitles(info):
    """Returns only the subtitle tracks that actually belong to this
    video, not every language YouTube can auto-translate into.

    Manually-authored tracks (info['subtitles']) are always real, so
    they're all kept as-is. Auto-generated tracks (info['automatic_captions'])
    are a different story on YouTube specifically: yt-dlp's YouTube
    extractor exposes the genuine speech-recognition track under a
    "<lang>-orig" key, then ALSO adds a same-content plain "<lang>" key
    plus one entry for every language YouTube's translate feature can
    produce on the fly (100+ entries). When any "-orig" keys are
    present we keep only those (there's no need to also keep the
    "<lang>" duplicate, since it's the same underlying track); when
    none are present (most non-YouTube sites), there's no flood to
    filter, so every returned language is kept.
    """
    subtitles = []
    for lang in (info.get("subtitles") or {}).keys():
        subtitles.append({"lang": lang, "name": lang_display_name(lang), "auto": False})

    auto_captions = info.get("automatic_captions") or {}
    orig_suffix = "-orig"
    orig_langs = {k[: -len(orig_suffix)] for k in auto_captions if k.endswith(orig_suffix)}

    if orig_langs:
        kept_langs = orig_langs
    else:
        kept_langs = set(auto_captions.keys())

    for lang in sorted(kept_langs):
        subtitles.append({"lang": lang, "name": lang_display_name(lang), "auto": True})

    return subtitles


# --------------------------------------------------------------------
# Actions
# --------------------------------------------------------------------

def probe(req):
    req_id = req.get("id")
    url = req.get("url")
    if not url:
        send_error(req_id, "No URL provided to probe.")
        return
    if not require_ytdlp(req_id):
        return

    opts = {
        "quiet": True, "no_warnings": True, "noplaylist": True,
        "noprogress": True, "logtostderr": True,
        "skip_download": True,
    }

    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)
    except Exception as e:
        send_error(req_id, f"Could not read video info: {e}")
        return

    formats = info.get("formats") or []
    heights = sorted({
        f.get("height") for f in formats
        if f.get("height") and f.get("vcodec") not in (None, "none")
    }, reverse=True)

    send_message({
        "id": req_id,
        "type": "info",
        "title": info.get("title"),
        "thumbnail": info.get("thumbnail"),
        "duration_string": info.get("duration_string"),
        "extractor": info.get("extractor_key") or info.get("extractor"),
        "video_heights": heights,
        "subtitles": collect_subtitles(info),
    })


def probe_playlist(req):
    """Extract playlist metadata and entry list without downloading.
    Uses flat extraction so we get titles/URLs quickly even for large
    playlists — individual video probing happens on demand when each
    entry's turn to download comes up in the queue."""
    req_id = req.get("id")
    url = req.get("url")
    if not url:
        send_error(req_id, "No URL provided to probe playlist.")
        return
    if not require_ytdlp(req_id):
        return

    opts = {
        "quiet": True, "no_warnings": True,
        "noplaylist": False,          # allow playlist extraction
        "extract_flat": "in_playlist",  # list entries, don't resolve formats
        "noprogress": True, "logtostderr": True,
        "skip_download": True,
    }

    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)
    except Exception as e:
        send_error(req_id, f"Could not read playlist info: {e}")
        return

    # If yt-dlp returned a single video (not a playlist), info won't have
    # an "_type" of "playlist" — tell the extension to fall back to the
    # normal single-video probe flow.
    if info.get("_type") != "playlist":
        send_message({
            "id": req_id,
            "type": "playlist_info",
            "is_playlist": False,
        })
        return

    entries = []
    for i, entry in enumerate(info.get("entries") or [], start=1):
        entries.append({
            "index": i,
            "title": entry.get("title") or f"Video {i}",
            "url": entry.get("url") or entry.get("webpage_url") or "",
            "duration_string": entry.get("duration_string") or entry.get("duration"),
            "thumbnail": entry.get("thumbnail") or entry.get("thumbnails", [{}])[0].get("url") or "",
            "id": entry.get("id") or "",
        })

    send_message({
        "id": req_id,
        "type": "playlist_info",
        "is_playlist": True,
        "title": info.get("title") or "Untitled Playlist",
        "uploader": info.get("uploader"),
        "entry_count": len(entries),
        "entries": entries,
    })


def download_video(req):
    req_id = req.get("id")
    url = req.get("url")
    height = req.get("height")
    if not url or not height:
        send_error(req_id, "download_video requires both 'url' and 'height'.")
        return
    if not require_ytdlp(req_id):
        return

    job = register_job(req_id, "video")
    opts, ffmpeg_loc = base_opts(job)
    if not ffmpeg_loc:
        unregister_job(req_id)
        send_error(req_id, "ffmpeg was not found. Install it and make sure it's on your PATH.")
        return

    fmt = (
        f"bestvideo[height<={height}][ext=mp4]+bestaudio[ext=m4a]/"
        f"bestvideo[height<={height}]+bestaudio/"
        f"bestvideo[height<={height}]/"
        f"best[height<={height}]/"
        f"best"
    )
    opts.update({
        "format": fmt,
        "merge_output_format": "mp4",
        "outtmpl": str(DOWNLOAD_DIR / f"%(title).150B [%(id)s]_{height}p.%(ext)s"),
        "progress_hooks": [make_progress_hook(req_id, "video", job)],
        "postprocessor_hooks": [make_postprocessor_hook(req_id, job)],
    })

    def work():
        if job["cancel_event"].is_set():
            raise DownloadCancelled("Download cancelled by user.")
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=True)
            filepath = ydl.prepare_filename(info)
            base, _ = os.path.splitext(filepath)
            final = None
            for ext in ("mp4", "mkv", "webm"):
                cand = base + "." + ext
                if os.path.exists(cand):
                    final = cand
                    break
            filepath = final or filepath
        send_message({"id": req_id, "type": "finished", "filepath": filepath})

    run_job_in_thread(req_id, work)


def download_audio(req):
    req_id = req.get("id")
    url = req.get("url")
    audio_format = req.get("format", "mp3")
    quality = req.get("quality", "best")
    if not url:
        send_error(req_id, "download_audio requires a 'url'.")
        return
    if not require_ytdlp(req_id):
        return

    job = register_job(req_id, "audio")
    opts, ffmpeg_loc = base_opts(job)
    if not ffmpeg_loc:
        unregister_job(req_id)
        send_error(req_id, "ffmpeg was not found. Install it and make sure it's on your PATH.")
        return

    preferred_quality = "0" if quality == "best" else str(quality)
    quality_label = "best" if quality == "best" else f"{quality}k"
    opts.update({
        "format": "bestaudio/best",
        "outtmpl": str(DOWNLOAD_DIR / f"%(title).150B [%(id)s]_{quality_label}.%(ext)s"),
        "postprocessors": [{
            "key": "FFmpegExtractAudio",
            "preferredcodec": audio_format,
            "preferredquality": preferred_quality,
        }],
        "progress_hooks": [make_progress_hook(req_id, "audio", job)],
        "postprocessor_hooks": [make_postprocessor_hook(req_id, job)],
    })

    def work():
        if job["cancel_event"].is_set():
            raise DownloadCancelled("Download cancelled by user.")
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=True)
            base, _ = os.path.splitext(ydl.prepare_filename(info))
            filepath = f"{base}.{audio_format}"
        send_message({"id": req_id, "type": "finished", "filepath": filepath})

    run_job_in_thread(req_id, work)


def download_subtitle(req):
    req_id = req.get("id")
    url = req.get("url")
    lang = req.get("lang", "en")
    sub_format = req.get("sub_format", "srt")
    auto = bool(req.get("auto"))
    if not url:
        send_error(req_id, "download_subtitle requires a 'url'.")
        return
    if not require_ytdlp(req_id):
        return

    job = register_job(req_id, "subtitles")
    opts, ffmpeg_loc = base_opts(job)
    if not ffmpeg_loc:
        unregister_job(req_id)
        send_error(req_id, "ffmpeg was not found. Install it and make sure it's on your PATH.")
        return

    opts.update({
        "skip_download": True,
        "writesubtitles": not auto,
        "writeautomaticsub": auto,
        "subtitleslangs": [lang],
        "subtitlesformat": "srt/ttml/vtt/best",
        "keepvideo": True,
        "postprocessors": [{
            "key": "FFmpegSubtitlesConvertor",
            "format": sub_format,
            "when": "before_dl",
        }],
        "progress_hooks": [make_progress_hook(req_id, "subtitles", job)],
        "postprocessor_hooks": [make_postprocessor_hook(req_id, job)],
    })

    def work():
        if job["cancel_event"].is_set():
            raise DownloadCancelled("Download cancelled by user.")
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=True)
            base, _ = os.path.splitext(ydl.prepare_filename(info))
            filepath = f"{base}.{lang}.{sub_format}"
        send_message({"id": req_id, "type": "finished", "filepath": filepath})

    run_job_in_thread(req_id, work)


def cancel_job(req):
    req_id = req.get("job_id") or req.get("id")
    job = get_job(req_id)
    if not job:
        send_error(req.get("id"), "No active job with that id to cancel (it may have already finished).")
        return
    # Immediate acknowledgement so the popup shows something happened
    # right away, even though the actual worker thread may take a
    # moment to notice the flag and unwind.
    send_message({
        "id": req_id, "type": "progress", "status": "processing",
        "stage": "stopping", "percent": None, "speed": None, "eta": None,
    })
    job["cancel_event"].set()


def ping(req):
    # Used purely as a liveness probe by the extension's keep-alive
    # alarm; deliberately does not touch ACTIVE_JOBS. No reply needed --
    # if this process is dead, the browser's onDisconnect firing is
    # itself the signal, which is what we actually care about.
    pass


ACTIONS = {
    "probe": probe,
    "probe_playlist": probe_playlist,
    "download_video": download_video,
    "download_audio": download_audio,
    "download_subtitle": download_subtitle,
    "cancel_job": cancel_job,
    "ping": ping,
}


# --------------------------------------------------------------------
# Main loop
# --------------------------------------------------------------------

def main():
    send_log(f"RetroTube bridge started. Downloads go to: {DOWNLOAD_DIR}")
    while True:
        try:
            req = read_message()
        except SystemExit:
            raise
        except Exception:
            send_log(f"Malformed message from extension:\n{traceback.format_exc()}")
            continue

        action = req.get("action")
        handler = ACTIONS.get(action)
        if handler is None:
            send_error(req.get("id"), f"Unknown action: {action}")
            continue

        try:
            handler(req)
        except Exception as e:
            send_error(req.get("id"), f"Unhandled error: {e}\n{traceback.format_exc()}")


if __name__ == "__main__":
    main()