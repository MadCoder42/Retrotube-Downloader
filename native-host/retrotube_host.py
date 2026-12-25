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
import time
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


def _parse_concurrent_fragments():
    raw = os.environ.get("RETROTUBE_CONCURRENT_FRAGMENTS", "8")
    try:
        return max(1, min(32, int(raw)))
    except (TypeError, ValueError):
        return 8


# Parallel fragment downloads for HLS (.m3u8) and DASH (.mpd) streams.
# yt-dlp defaults to 1 (sequential), which stalls on fragmented sites
# due to per-segment latency and disk overhead. 8 fits cleanly within
# urllib3's default per-host connection pool (10) so TLS sockets are reused.
CONCURRENT_FRAGMENTS = _parse_concurrent_fragments()

# Minimum interval between "downloading" progress frames sent over the
# Native Messaging stdout pipe. Emitting on every yt-dlp read() floods
# Chrome's small pipe buffer and background.js storage writes, blocking
# the download thread and causing yt-dlp's adaptive block_size to shrink
# into a KB/s death spiral.
PROGRESS_INTERVAL_SEC = 0.2

# Initial read buffer size in bytes. yt-dlp defaults to 1024 (1 KB),
# which resets at the start of every HLS/DASH fragment.
DOWNLOAD_BUFFER_SIZE = 65536

ANSI_RE = re.compile(r"\x1b\[[0-9;]*m")

# Audio containers that can carry an embedded cover image. WAV (and raw
# AAC/ADTS) have no standard attached-picture mechanism, and yt-dlp's
# EmbedThumbnail post-processor *raises* on them, which would fail the
# whole download -- so those formats are deliberately skipped.
COVER_ART_FORMATS = {"mp3", "m4a", "opus", "ogg", "flac"}
# yt-dlp writes cover art into these via the `mutagen` library rather
# than ffmpeg, so they need it installed (see requirements.txt).
COVER_ART_NEEDS_MUTAGEN = {"opus", "ogg", "flac"}
# Image files yt-dlp may leave next to a download (--write-thumbnail).
THUMBNAIL_EXTS = (".jpg", ".jpeg", ".png", ".webp")
# libopus refuses bitrates above 256 kbps *per channel*, so a mono
# source asked for 320 kbps would abort the whole job. Opus is
# transparent far below this anyway, so higher requests are capped.
OPUS_MAX_KBPS = 256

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
    behind by a cancelled job, including yt-dlp's .part/.ytdl sidecars
    and concurrent HLS/DASH -Frag* temporary files."""
    for path in list(job.get("tmp_files", ())):
        # Cover art is written next to the media file *before* the
        # transfer starts (same name, image extension), so a cancel
        # mid-download would otherwise leave an orphaned .jpg/.webp.
        base_no_part = path[:-5] if path.endswith(".part") else path
        stem = os.path.splitext(base_no_part)[0]
        sidecars = [stem + ext for ext in THUMBNAIL_EXTS]
        candidates = [
            path,
            f"{path}.part",
            f"{path}.ytdl",
            f"{base_no_part}.ytdl",
            *sidecars,
        ]
        # Clean up any leftover fragment files (e.g. "<file>.part-Frag12")
        # created by FragmentFD / concurrent_fragment_downloads.
        try:
            parent = Path(path).parent
            frag_prefixes = (
                f"{Path(path).name}-Frag",
                f"{Path(base_no_part).name}.part-Frag",
            )
            if parent.is_dir():
                for entry in parent.iterdir():
                    if entry.name.startswith(frag_prefixes):
                        candidates.append(str(entry))
        except OSError:
            pass
        for candidate in candidates:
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


def _js_runtime_opts():
    """Enable every JS runtime supported by the installed yt-dlp (deno,
    node, bun, quickjs) rather than only deno, plus the hash-verified
    GitHub EJS fallback when yt-dlp-ejs isn't installed locally. Without
    an active JS runtime, sites like YouTube cannot solve the `n`
    anti-throttling challenge and cap transfers to ~50-80 KB/s."""
    opts = {}
    try:
        from yt_dlp.YoutubeDL import supported_js_runtimes
        opts["js_runtimes"] = {name: {} for name in supported_js_runtimes.value}
        opts["remote_components"] = ["ejs:github"]
    except ImportError:
        pass
    return opts


class _BridgeLogger:
    """Minimal yt-dlp logger that forwards fragment/HTTP retry notices
    to the extension's SYSTEM LOG without ever writing raw text to
    stdout (which would corrupt Native Messaging framing)."""

    def __init__(self, job):
        self._job = job

    def debug(self, msg):
        if isinstance(msg, str) and ("Retrying" in msg or "Skipping fragment" in msg):
            clean = re.sub(r"\s+", " ", strip_ansi(msg)).strip()
            if clean:
                send_log(clean)

    def warning(self, msg):
        pass

    def error(self, msg):
        # Record the underlying error so we can surface a clear message
        # if yt-dlp's concurrent fragment pool aborts with a secondary
        # "write to closed file" ValueError on the main thread.
        if isinstance(msg, str) and msg.strip():
            self._job["last_error"] = re.sub(r"\s+", " ", strip_ansi(msg)).strip()


def _make_retry_sleep(job, base, factor, cap):
    """Cancel-aware exponential backoff for yt-dlp's retry_sleep_functions.
    Waits via job['cancel_event'].wait() so Stop cancels immediately
    instead of blocking for the full backoff window."""
    def sleep_fn(n):
        if job["cancel_event"].is_set():
            raise DownloadCancelled("Download cancelled by user.")
        delay = min(base * (factor ** n), cap)
        if job["cancel_event"].wait(delay):
            raise DownloadCancelled("Download cancelled by user.")
        return 0  # already slept interruptibly
    return sleep_fn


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
        "logger": _BridgeLogger(job),
        "outtmpl": OUTTMPL,
        # Download performance & integrity defaults:
        # - concurrent_fragment_downloads + 64KB buffer keep HLS/DASH fast.
        # - skip_unavailable_fragments=False ensures yt-dlp never silently
        #   drops failed segments and merges a video with missing seconds.
        # - exponential retry_sleep_functions let transient 429/503/network
        #   blips and Windows file-access locks recover instead of burning
        #   all retries in milliseconds.
        "concurrent_fragment_downloads": CONCURRENT_FRAGMENTS,
        "buffersize": DOWNLOAD_BUFFER_SIZE,
        "retries": 10,
        "fragment_retries": 10,
        "file_access_retries": 10,
        "skip_unavailable_fragments": False,
        "retry_sleep_functions": {
            "http": _make_retry_sleep(job, 1.0, 1.5, 10.0),
            "fragment": _make_retry_sleep(job, 1.0, 1.5, 10.0),
            "file_access": _make_retry_sleep(job, 0.1, 2.0, 2.0),
        },
        # Also checked here: this is the earliest hook yt-dlp calls
        # after extraction finishes and before the actual download
        # starts, so a Stop click that lands during the (sometimes
        # slow) extraction phase still takes effect right away instead
        # of waiting for the first progress tick.
        "match_filter": make_cancel_check(job),
        **_js_runtime_opts(),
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
    throttle_lock = threading.Lock()
    last_sent = [0.0]

    def hook(d):
        # Track whatever file yt-dlp is currently writing, so a cancel
        # can clean it up afterwards.
        tmp = d.get("tmpfilename") or d.get("filename")
        if tmp and tmp not in job["tmp_files"]:
            job["tmp_files"].add(tmp)

        if job["cancel_event"].is_set():
            raise DownloadCancelled("Download cancelled by user.")

        status = d.get("status")
        if status == "downloading":
            # Throttle stdout frames so yt-dlp's tight read() loop never
            # stalls on Native Messaging pipe backpressure or drags
            # HttpFD.best_block_size() down into KB/s speeds.
            now = time.monotonic()
            with throttle_lock:
                if now - last_sent[0] < PROGRESS_INTERVAL_SEC:
                    return
                last_sent[0] = now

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
            with throttle_lock:
                last_sent[0] = 0.0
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
            with throttle_lock:
                last_sent[0] = 0.0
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
            f"yt-dlp is not installed for the interpreter in use ({sys.executable}). "
            f"Run: {sys.executable} -m pip install -r requirements.txt  "
            "(or re-run install.py with --python pointing at the venv that has it)",
        )
        return False
    return True


def mutagen_available():
    try:
        import mutagen  # noqa: F401
        return True
    except ImportError:
        return False


def build_audio_postprocessors(audio_format, preferred_quality):
    """Returns (postprocessors, write_thumbnail, notice).

    Cover art needs three cooperating pieces, and missing any one of
    them silently produces a file with no artwork:
      1. writethumbnail=True so yt-dlp actually downloads the image
         (SoundCloud, Bandcamp, YouTube Music... all expose it as the
         info dict's thumbnail, but yt-dlp only fetches it on request);
      2. FFmpegThumbnailsConvertor -> JPG, because many sites serve
         WebP/PNG which players and taggers handle poorly;
      3. EmbedThumbnail, which must run *after* FFmpegExtractAudio so
         the picture is attached to the final audio file, not the
         intermediate download.
    `notice` is a human-readable reason when art had to be skipped.
    """
    pps = [{
        "key": "FFmpegExtractAudio",
        "preferredcodec": audio_format,
        "preferredquality": preferred_quality,
    }]

    if audio_format not in COVER_ART_FORMATS:
        return pps, False, (
            f"Cover art skipped: {audio_format.upper()} can't hold "
            "embedded artwork. Use MP3, M4A or OPUS to keep it."
        )
    if audio_format in COVER_ART_NEEDS_MUTAGEN and not mutagen_available():
        return pps, False, (
            f"Cover art skipped: embedding it in {audio_format.upper()} "
            "needs the 'mutagen' package. Run: pip install mutagen"
        )

    pps += [
        {"key": "FFmpegThumbnailsConvertor", "format": "jpg", "when": "before_dl"},
        {"key": "EmbedThumbnail", "already_have_thumbnail": False},
    ]
    return pps, True, None


# yt-dlp stream-copies (no re-encode) when the source codec already
# matches the requested container, and in that case the quality setting
# has no effect. Maps our output format -> the codec family it implies.
_TARGET_CODEC_FAMILY = {"mp3": "mp3", "m4a": "aac", "opus": "opus"}


def _codec_family(codec):
    c = (codec or "").lower()
    if c.startswith(("mp4a", "aac")):
        return "aac"
    return "mp3" if c.startswith("mp3") else c.split(".")[0]


def audio_quality_note(info, audio_format, quality):
    """Explains a bitrate result the user might not expect, or None.

    A bitrate can only be *chosen* when yt-dlp re-encodes, and a
    re-encode can never be better than its source, so asking for
    320 kbps from a 128 kbps source just makes a bigger file.
    """
    if audio_format == "wav" or quality == "best":
        return None
    try:
        target = int(quality)
    except (TypeError, ValueError):
        return None
    chosen = (info.get("requested_downloads") or [info])[0]
    src_abr = chosen.get("abr") or info.get("abr")
    if not src_abr:
        return None
    src_abr = round(src_abr)
    family = _codec_family(chosen.get("acodec") or info.get("acodec"))
    if family == _TARGET_CODEC_FAMILY.get(audio_format):
        return (
            f"Source audio is already {src_abr} kbps {audio_format.upper()}, "
            f"so it was saved as-is (no re-encode); the {target} kbps "
            "setting only applies when converting."
        )
    if target > src_abr * 1.05:
        return (
            f"Note: the source audio is only ~{src_abr} kbps. The {target} kbps "
            "file is a re-encode and can't sound better than the source."
        )
    return None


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
                msg = f"{e}"
                if isinstance(e, ValueError) and "closed file" in msg and job and job.get("last_error"):
                    msg = (
                        "Download aborted to avoid missing video segments "
                        f"({job['last_error']}). Try downloading again to resume."
                    )
                send_error(req_id, msg)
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
# Cue overlap cleanup
# --------------------------------------------------------------------

_SUB_TIME_RE = re.compile(
    r"(?:(\d{1,2}):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?"
)

# Matches an SRT/VTT cue timing line, capturing the start and end
# timestamps. The end group is greedy so the optional cue-settings tail
# (e.g. WebVTT's " align:start position:..." or "REGION:") is dropped.
_SUB_TIME_LINE_RE = re.compile(
    r"\s*(?P<start>" + _SUB_TIME_RE.pattern + r")"
    r"\s*-->\s*"
    r"(?P<end>" + _SUB_TIME_RE.pattern + r")"
)


def _ts_to_ms(h, m, s, frac):
    """Turn an SRT/VTT timestamp regex match into milliseconds."""
    ms = int(frac) if frac else 0
    # Pad fractional part: "5" -> 500, "50" -> 500, "500" -> 500.
    if frac and len(frac) < 3:
        ms = int(frac.ljust(3, "0"))
    total = (int(h) * 3600 if h else 0) + int(m) * 60 + int(s)
    return total * 1000 + ms


def _ms_to_srt_ts(ms):
    if ms < 0:
        ms = 0
    h, ms = divmod(ms, 3600000)
    m, ms = divmod(ms, 60000)
    s, ms = divmod(ms, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def _ms_to_vtt_ts(ms):
    if ms < 0:
        ms = 0
    h, ms = divmod(ms, 3600000)
    m, ms = divmod(ms, 60000)
    s, ms = divmod(ms, 1000)
    return f"{h:02d}:{m:02d}:{s:02d}.{ms:03d}"


def _ms_to_ass_ts(ms):
    """ASS centisecond timing (e.g. 0:01:23.45)."""
    if ms < 0:
        ms = 0
    h, ms = divmod(ms, 3600000)
    m, ms = divmod(ms, 60000)
    s, ms = divmod(ms, 1000)
    cs = ms // 10
    return f"{h:d}:{m:02d}:{s:02d}.{cs:02d}"


def _clamp_srt(path):
    """Parse an SRT file, clamp each cue's end to before the next cue's
    start, and rewrite it in place."""
    with open(path, "r", encoding="utf-8-sig") as f:
        raw = f.read()
    blocks = re.split(r"\r?\n\r?\n", raw.strip())
    cues = []          # (index_str, start_ms, end_ms, text_lines)
    for block in blocks:
        lines = block.splitlines()
        if len(lines) < 3:
            continue
        # First line may be an index or (rarely) the time line itself.
        time_line_idx = 0
        if "-->" not in lines[0]:
            time_line_idx = 1
        if time_line_idx >= len(lines) or "-->" not in lines[time_line_idx]:
            continue
        m = _SUB_TIME_LINE_RE.search(lines[time_line_idx])
        if not m:
            continue
        sm = _SUB_TIME_RE.fullmatch(m.group("start").strip())
        em = _SUB_TIME_RE.fullmatch(m.group("end").strip())
        if not sm or not em:
            continue
        start = _ts_to_ms(*sm.groups())
        end = _ts_to_ms(*em.groups())
        text = lines[time_line_idx + 1:]
        idx_str = lines[0] if time_line_idx == 1 else str(len(cues) + 1)
        cues.append((idx_str, start, end, text))

    # Apply the clamp: a cue may not run past the next cue's start.
    GAP_MS = 1
    for i in range(len(cues)):
        if i + 1 < len(cues):
            next_start = cues[i + 1][1]
            if cues[i][2] > next_start - GAP_MS:
                cues[i] = (
                    cues[i][0], cues[i][1],
                    max(cues[i][1] + GAP_MS, next_start - GAP_MS),
                    cues[i][3],
                )

    out = []
    for idx_str, start, end, text in cues:
        out.append(idx_str)
        out.append(f"{_ms_to_srt_ts(start)} --> {_ms_to_srt_ts(end)}")
        out.extend(text)
        out.append("")
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(out) + "\n")


def _clamp_vtt(path):
    """Parse a WebVTT file, clamp each cue's end to before the next cue's
    start, rewrite in place. Preserves the header and any NOTE/style
    blocks by only rewriting cue timing, not the header region."""
    with open(path, "r", encoding="utf-8-sig") as f:
        raw = f.read()
    blocks = re.split(r"\r?\n\r?\n", raw)
    cues = []          # list of [header_lines, start, end, text_lines] dicts
    # First block is the WEBVTT header.
    for i, block in enumerate(blocks):
        lines = block.splitlines()
        if i == 0:
            continue
        if not any("-->" in ln for ln in lines):
            continue
        time_line_idx = next(
            (j for j, ln in enumerate(lines) if "-->" in ln), None
        )
        if time_line_idx is None:
            continue
        m = _SUB_TIME_LINE_RE.search(lines[time_line_idx])
        if not m:
            continue
        sm = _SUB_TIME_RE.fullmatch(m.group("start").strip())
        em = _SUB_TIME_RE.fullmatch(m.group("end").strip())
        if not sm or not em:
            continue
        start = _ts_to_ms(*sm.groups())
        end = _ts_to_ms(*em.groups())
        text = lines[time_line_idx + 1:]
        cues.append((time_line_idx, start, end, lines, text))

    GAP_MS = 1
    for i in range(len(cues)):
        if i + 1 < len(cues):
            next_start = cues[i + 1][1]
            if cues[i][2] > next_start - GAP_MS:
                cues[i] = (
                    cues[i][0], cues[i][1],
                    max(cues[i][1] + GAP_MS, next_start - GAP_MS),
                    cues[i][3], cues[i][4],
                )

    # Rebuild: keep header block verbatim, then rewrite cue timing.
    out_blocks = [blocks[0]]
    for time_line_idx, start, end, lines, text in cues:
        new_block = list(lines)
        new_block[time_line_idx] = (
            f"{_ms_to_vtt_ts(start)} --> {_ms_to_vtt_ts(end)}"
        )
        new_block[time_line_idx + 1:] = text
        out_blocks.append("\n".join(new_block))
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n\n".join(out_blocks) + "\n")


def _clamp_ass(path):
    """Clamp each ASS Dialogue event's end time to before the next event's
    start. ASS timing lives in the Start/End fields of each Dialogue
    line, in H:MM:SS.cc format."""
    with open(path, "r", encoding="utf-8-sig") as f:
        lines = f.read().splitlines()
    # Find the [Events] section and the Format line so we know which
    # comma-separated field index holds Start and End.
    events_idx = None
    format_idx = None
    start_field = end_field = None
    dialogue_lines = []   # (line_index, start_ms, end_ms)
    for i, ln in enumerate(lines):
        if ln.strip().lower().startswith("[events"):
            events_idx = i
        elif ln.startswith("Format:") and events_idx is not None:
            fields = [f.strip() for f in ln[len("Format:"):].split(",")]
            if "Start" in fields and "End" in fields:
                start_field = fields.index("Start")
                end_field = fields.index("End")
                format_idx = i
        elif (events_idx is not None and format_idx is not None
              and ln.startswith("Dialogue:")):
            parts = ln[len("Dialogue:"):].split(",")
            if len(parts) > max(start_field, end_field):
                sm = _SUB_TIME_RE.fullmatch(parts[start_field].strip())
                em = _SUB_TIME_RE.fullmatch(parts[end_field].strip())
                if sm and em:
                    start = _ts_to_ms(*sm.groups())
                    end = _ts_to_ms(*em.groups())
                    dialogue_lines.append((i, start, end))

    if not dialogue_lines or start_field is None:
        return  # not an ASS file we understand; leave untouched

    # ASS events are usually already in order; sort just in case.
    GAP_MS = 10  # ASS centisecond resolution (~10ms) needs a real gap
    dialogue_lines.sort(key=lambda t: t[1])
    clamped = {}  # line_index -> new_end_ms
    for i, (line_idx, start, end) in enumerate(dialogue_lines):
        if i + 1 < len(dialogue_lines):
            next_start = dialogue_lines[i + 1][1]
            if end > next_start - GAP_MS:
                end = max(start + GAP_MS, next_start - GAP_MS)
                clamped[line_idx] = end

    for line_idx, new_end in clamped.items():
        ln = lines[line_idx]
        parts = ln[len("Dialogue:"):].split(",")
        parts[end_field] = " " + _ms_to_ass_ts(new_end)
        lines[line_idx] = "Dialogue:" + ",".join(parts)

    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")


def clamp_subtitle_overlaps(path):
    """No-op if the file is missing or an unknown format; otherwise makes
    cue end times non-overlapping in place. Returns True if rewritten."""
    if not path or not os.path.exists(path):
        return False
    ext = path.rsplit(".", 1)[-1].lower() if "." in path else ""
    try:
        if ext == "srt":
            _clamp_srt(path)
        elif ext == "vtt":
            _clamp_vtt(path)
        elif ext == "ass":
            _clamp_ass(path)
        else:
            return False
        return True
    except Exception as e:
        send_log(f"Subtitle overlap cleanup skipped for {path}: {e}")
        return False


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
        **_js_runtime_opts(),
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
        **_js_runtime_opts(),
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
    if audio_format == "opus" and preferred_quality.isdigit() and int(preferred_quality) > OPUS_MAX_KBPS:
        send_log(
            f"Opus is capped at {OPUS_MAX_KBPS} kbps: higher rates fail on mono "
            "sources and add nothing audible."
        )
        quality = preferred_quality = str(OPUS_MAX_KBPS)
        quality_label = f"{OPUS_MAX_KBPS}k"
    postprocessors, write_thumbnail, notice = build_audio_postprocessors(
        audio_format, preferred_quality
    )
    if notice:
        send_log(notice)
    opts.update({
        "format": "bestaudio/best",
        "outtmpl": str(DOWNLOAD_DIR / f"%(title).150B [%(id)s]_{quality_label}.%(ext)s"),
        "writethumbnail": write_thumbnail,
        "postprocessors": postprocessors,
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
            note = audio_quality_note(info, audio_format, quality)
            if note:
                send_log(note)
        send_message({"id": req_id, "type": "finished", "filepath": filepath})

    run_job_in_thread(req_id, work)


def download_subtitle(req):
    req_id = req.get("id")
    url = req.get("url")
    lang = req.get("lang") or req.get("sub_lang") or "en"
    sub_format = req.get("sub_format") or "srt"
    auto = req.get("auto")
    if auto is None:
        auto = req.get("sub_auto", False)
    auto = bool(auto)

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
        "subtitlesformat": "srt/vtt/ttml/best",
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
            if os.path.exists(filepath):
                pass
            elif os.path.exists(f"{base}.{lang}.srt"):
                filepath = f"{base}.{lang}.srt"
            elif os.path.exists(f"{base}.{lang}.vtt"):
                filepath = f"{base}.{lang}.vtt"
            elif os.path.exists(f"{base}.{lang}.ass"):
                filepath = f"{base}.{lang}.ass"
            elif os.path.exists(f"{base}.{lang}.ttml"):
                filepath = f"{base}.{lang}.ttml"

        clamp_subtitle_overlaps(filepath)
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
    ytdlp_ver = getattr(getattr(yt_dlp, "version", None), "__version__", "unknown") if yt_dlp else "NOT INSTALLED"
    send_log(f"Python: {sys.executable} | yt-dlp: {ytdlp_ver}")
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