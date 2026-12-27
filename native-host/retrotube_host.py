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
    download_video           -> downloads + muxes video (mp4/mkv/webm) at
                                 the requested max height or best.
    download_audio           -> extracts audio at the requested codec/quality.
    download_subtitle        -> downloads (and, if needed, converts) a
                                 subtitle track in the requested format.
    download_direct_subtitle -> downloads a direct .vtt/.srt/.ass/.ttml URL
                                 with optional headers/cookies and converts
                                 if needed.
    cancel_job               -> stops a job, deletes any partial file(s) it
                                 had written, and drops it from memory.

Downloads run on their own background thread so the main loop stays
free to accept cancel messages (and new probes) while a transfer is in
progress. Every response is tagged with the same "id" the request
carried, and "type" is one of:
    info | progress | finished | error | cancelled | log
=======================================================================
"""

import ipaddress
import json
import os
import re
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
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
OUTTMPL = str(DOWNLOAD_DIR / "%(title).150B.%(ext)s")


def _parse_int_env(name, default, lo=1, hi=32):
    raw = os.environ.get(name)
    if raw is None:
        return default
    try:
        return max(lo, min(hi, int(raw)))
    except (TypeError, ValueError):
        return default


def _parse_concurrent_fragments():
    return _parse_int_env("RETROTUBE_CONCURRENT_FRAGMENTS", 8, 1, 32)


# Maximum Native Messaging JSON frame payload size (4 MB).
MAX_MESSAGE_BYTES = 4 * 1024 * 1024

# Maximum direct subtitle download size (15 MB) and redirect/ffmpeg caps.
MAX_DIRECT_SUB_BYTES = 15 * 1024 * 1024
MAX_DIRECT_SUB_REDIRECTS = 5
FFMPEG_SUB_TIMEOUT_SEC = 60

# Concurrency limits to avoid unbounded thread spawning / resource exhaustion.
MAX_CONCURRENT_PROBES = _parse_int_env("RETROTUBE_MAX_PROBES", 3, 1, 16)
MAX_CONCURRENT_DOWNLOADS = _parse_int_env("RETROTUBE_MAX_DOWNLOADS", 3, 1, 16)
MAX_QUEUED_DOWNLOADS = max(MAX_CONCURRENT_DOWNLOADS * 4, 12)

PROBE_EXECUTOR = ThreadPoolExecutor(
    max_workers=MAX_CONCURRENT_PROBES,
    thread_name_prefix="retrotube-probe",
)
DOWNLOAD_SEMAPHORE = threading.Semaphore(MAX_CONCURRENT_DOWNLOADS)
_FINALIZE_FILE_LOCK = threading.Lock()
_ACL_RESTRICTED_DIRS = set()
_ACL_LOCK = threading.Lock()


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

VALID_VIDEO_FORMATS = ("mp4", "mkv", "webm")
VALID_AUDIO_FORMATS = ("mp3", "m4a", "opus", "wav")
VALID_AUDIO_QUALITIES = ("best", "320", "256", "192", "128", "96", "64")
VALID_SUB_FORMATS = ("srt", "vtt", "ass")
_FFMPEG_SUB_INPUT_FORMATS = {"vtt": "webvtt", "srt": "srt", "ass": "ass"}
_SENSITIVE_REDIRECT_HEADERS = {"cookie", "authorization", "referer"}

GENERIC_TITLES = {
    "index", "master", "playlist", "video", "stream", "media", "audio",
    "manifest", "chunklist", "untitled",
}

VIDEO_EXTS = {
    "mp4", "mkv", "webm", "mov", "m4v", "flv", "avi", "ogv", "3gp", "ts", "m2ts",
}
AUDIO_EXTS = {
    "mp3", "m4a", "opus", "ogg", "oga", "wav", "flac", "aac", "weba", "wma", "mka",
}
WINDOWS_RESERVED_NAMES = {
    "CON", "PRN", "AUX", "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
}
INVALID_FILENAME_CHARS_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f]+')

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


def _read_exact(stream, length):
    """Read exactly `length` bytes from `stream`, handling partial reads.
    Returns b'' on immediate EOF (0 bytes read); raises EOFError if the
    stream closes mid-frame."""
    if length == 0:
        return b""
    chunks = []
    remaining = length
    while remaining > 0:
        chunk = stream.read(remaining)
        if not chunk:
            if not chunks:
                return b""
            got = length - remaining
            raise EOFError(f"Unexpected EOF while reading {length} bytes (got {got}).")
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def read_message():
    raw_length = _read_exact(sys.stdin.buffer, 4)
    if len(raw_length) == 0:
        sys.exit(0)  # browser closed the pipe -> exit quietly
    length = struct.unpack("<I", raw_length)[0]
    if length == 0:
        raise ValueError("Empty Native Messaging frame.")
    if length > MAX_MESSAGE_BYTES:
        raise ValueError(
            f"Native Messaging frame size ({length} bytes) exceeds maximum ({MAX_MESSAGE_BYTES} bytes)."
        )
    data = _read_exact(sys.stdin.buffer, length)
    if len(data) != length:
        raise EOFError(f"Truncated Native Messaging frame: expected {length} bytes, got {len(data)}.")
    msg = json.loads(data.decode("utf-8"))
    if not isinstance(msg, dict):
        raise ValueError("Native Messaging payload must be a JSON object.")
    return msg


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
    and concurrent HLS/DASH -Frag* temporary files. Scans each unique
    parent directory at most once via os.scandir."""
    tmp_files = list(job.get("tmp_files", ()))
    if not tmp_files:
        return

    candidates = set()
    prefixes_by_dir = {}

    for path in tmp_files:
        if not path:
            continue
        # Cover art is written next to the media file *before* the
        # transfer starts (same name, image extension), so a cancel
        # mid-download would otherwise leave an orphaned .jpg/.webp.
        base_no_part = path[:-5] if path.endswith(".part") else path
        stem = os.path.splitext(base_no_part)[0]
        candidates.add(path)
        candidates.add(f"{path}.part")
        candidates.add(f"{path}.ytdl")
        candidates.add(f"{base_no_part}.ytdl")
        for ext in THUMBNAIL_EXTS:
            candidates.add(stem + ext)

        parent_dir = os.path.dirname(path) or "."
        name = os.path.basename(path)
        base_name = os.path.basename(base_no_part)
        dir_prefixes = prefixes_by_dir.setdefault(parent_dir, set())
        dir_prefixes.add(f"{name}-Frag")
        dir_prefixes.add(f"{base_name}.part-Frag")

    # Clean up any leftover fragment files (e.g. "<file>.part-Frag12")
    # created by FragmentFD / concurrent_fragment_downloads.
    for parent_dir, prefix_set in prefixes_by_dir.items():
        prefixes = tuple(prefix_set)
        try:
            with os.scandir(parent_dir) as it:
                for entry in it:
                    if entry.name.startswith(prefixes):
                        candidates.add(entry.path)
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


_WINDOWS_SENSITIVE_TOP_DIRS = {
    "windows",
    "system32",
    "program files",
    "program files (x86)",
    "programdata",
}
_POSIX_SENSITIVE_ROOTS = (
    "/etc",
    "/bin",
    "/sbin",
    "/usr",
    "/boot",
    "/sys",
    "/proc",
    "/dev",
)


def _is_sensitive_dir(raw_path, resolved_path=None):
    """Return True if raw_path or resolved_path points to a sensitive
    system or credential directory that should never be used for downloads."""
    if os.name == "nt":
        paths_to_check = []
        if raw_path:
            try:
                paths_to_check.append(Path(raw_path).expanduser())
            except Exception:
                pass
        if resolved_path is not None:
            paths_to_check.append(Path(resolved_path))

        home = Path.home().resolve()
        sensitive_home_dirs = (
            (home / ".ssh").resolve(),
            (home / ".gnupg").resolve(),
        )
        env_sensitive = []
        for env_key in ("SystemRoot", "WINDIR", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"):
            val = os.environ.get(env_key)
            if val:
                try:
                    env_sensitive.append(Path(val).resolve())
                except Exception:
                    pass

        for p in paths_to_check:
            try:
                rp = p.resolve()
            except Exception:
                rp = p
            parts = rp.parts
            # Block drive roots like C:\ or UNC roots.
            if len(parts) <= 1:
                return True
            if len(parts) >= 2 and parts[1].lower() in _WINDOWS_SENSITIVE_TOP_DIRS:
                return True
            rp_lower = os.path.normcase(str(rp))
            for sens in (*env_sensitive, *sensitive_home_dirs):
                sens_lower = os.path.normcase(str(sens))
                if rp_lower == sens_lower or rp_lower.startswith(sens_lower + os.sep):
                    return True
        return False

    # POSIX checks (use posix-style normalization so this is also testable cross-platform).
    raw_str = str(raw_path or "").strip()
    candidates = []
    if raw_str:
        if raw_str == "~" or raw_str.startswith("~/"):
            expanded = os.path.expanduser(raw_str)
            candidates.append(expanded)
        candidates.append(raw_str)
    if resolved_path is not None:
        candidates.append(str(resolved_path))

    home_posix = os.path.expanduser("~").replace("\\", "/").rstrip("/")
    sensitive_posix = list(_POSIX_SENSITIVE_ROOTS) + [
        f"{home_posix}/.ssh",
        f"{home_posix}/.gnupg",
        "/private/etc",
    ]

    for c in candidates:
        norm = c.replace("\\", "/")
        # Collapse duplicate slashes and trailing slashes (except root "/").
        while "//" in norm:
            norm = norm.replace("//", "/")
        if norm != "/":
            norm = norm.rstrip("/")
        if norm == "/":
            return True
        for root in sensitive_posix:
            r = root.replace("\\", "/").rstrip("/")
            if norm == r or norm.startswith(r + "/"):
                return True
    return False


def _assert_within_dir(path, target_dir):
    """Ensure `path` resolves inside `target_dir`; raises ValueError otherwise."""
    resolved_target = Path(target_dir).resolve()
    resolved_path = Path(path).resolve()
    try:
        resolved_path.relative_to(resolved_target)
    except ValueError:
        raise ValueError(f"Refusing to write outside download directory: {resolved_path}")
    return resolved_path


def _unique_filepath(path):
    """Return `path` if it does not exist, otherwise `<stem> (N)<suffix>`
    in the same directory so existing files are never silently overwritten."""
    p = Path(path)
    if not p.exists():
        return str(p)
    stem = p.stem
    suffix = p.suffix
    parent = p.parent
    for idx in range(1, 10000):
        cand = parent / f"{stem} ({idx}){suffix}"
        if not cand.exists():
            return str(cand)
    raise RuntimeError("Could not allocate a unique filename in target directory.")


def resolve_download_dir(raw_dir):
    """Resolve an optional per-request download directory override.
    Expands ~, resolves to an absolute path, blocks sensitive system
    directories, and creates it if needed. Falls back to DOWNLOAD_DIR
    when empty, invalid, or blocked."""
    if not raw_dir or not isinstance(raw_dir, str) or not raw_dir.strip():
        return DOWNLOAD_DIR
    raw_clean = raw_dir.strip()
    try:
        candidate = Path(raw_clean).expanduser().resolve()
        if _is_sensitive_dir(raw_clean, candidate):
            warn_msg = (
                f"Blocked sensitive download directory '{candidate}'; "
                f"falling back to {DOWNLOAD_DIR}."
            )
            sys.stderr.write(f"[retrotube_host] WARNING: {warn_msg}\n")
            sys.stderr.flush()
            try:
                send_log(warn_msg)
            except OSError:
                pass
            return DOWNLOAD_DIR
        candidate.mkdir(parents=True, exist_ok=True)
        return candidate
    except (OSError, ValueError, RuntimeError):
        return DOWNLOAD_DIR


def _resolve_allow_lan(req=None):
    """Return True if LAN/loopback URLs are explicitly allowed via env or request."""
    if os.environ.get("RETROTUBE_ALLOW_LAN") == "1":
        return True
    if isinstance(req, dict) and bool(req.get("allow_lan")):
        return True
    return False


def _validate_ip_address(ip_obj, allow_lan=False):
    """Validate a parsed ipaddress object against SSRF rules."""
    if isinstance(ip_obj, ipaddress.IPv6Address) and ip_obj.ipv4_mapped is not None:
        ip_obj = ip_obj.ipv4_mapped

    # Always block link-local (incl. 169.254.169.254 metadata), multicast,
    # and unspecified (0.0.0.0 / ::) even if allow_lan=True.
    if ip_obj.is_link_local:
        raise ValueError(f"Blocked link-local address: {ip_obj}")
    if ip_obj.is_multicast:
        raise ValueError(f"Blocked multicast address: {ip_obj}")
    if ip_obj.is_unspecified:
        raise ValueError(f"Blocked unspecified address: {ip_obj}")

    # Check loopback before is_reserved because Python marks IPv6 ::1 as both
    # is_loopback and is_reserved.
    if ip_obj.is_loopback:
        if allow_lan:
            return
        raise ValueError(
            f"Blocked loopback address ({ip_obj}). Enable 'Allow local network (LAN) streams' "
            "or set RETROTUBE_ALLOW_LAN=1 to allow local URLs."
        )

    # Always block reserved ranges (e.g. 240.0.0.0/4) even when allow_lan=True.
    if ip_obj.is_reserved:
        raise ValueError(f"Blocked reserved address: {ip_obj}")

    if ip_obj.is_private and not allow_lan:
        raise ValueError(
            f"Blocked private network address ({ip_obj}). Enable 'Allow local network (LAN) streams' "
            "or set RETROTUBE_ALLOW_LAN=1 to allow LAN URLs."
        )


def _url_origin(url):
    parsed = urllib.parse.urlparse(url)
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").lower()
    try:
        port = parsed.port
    except ValueError:
        port = None
    if port is None:
        port = 443 if scheme == "https" else (80 if scheme == "http" else None)
    return (scheme, host, port)


def validate_network_url(url, allow_lan=False):
    """Validate that `url` uses http/https and resolves only to permitted IPs.
    Returns the stripped URL string on success or raises ValueError."""
    if not isinstance(url, str) or not url.strip():
        raise ValueError("URL must be a non-empty string.")
    url_str = url.strip()
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in url_str):
        raise ValueError("URL contains invalid control characters.")

    parsed = urllib.parse.urlparse(url_str)
    scheme = (parsed.scheme or "").lower()
    if scheme not in ("http", "https"):
        raise ValueError(f"Unsupported URL scheme '{parsed.scheme}': only http and https are allowed.")

    host = parsed.hostname
    if not host:
        raise ValueError("URL must include a valid hostname.")

    try:
        port = parsed.port
    except ValueError:
        raise ValueError("URL contains an invalid port number.")

    host_clean = host.split("%", 1)[0]
    try:
        literal_ip = ipaddress.ip_address(host_clean)
    except ValueError:
        literal_ip = None

    if literal_ip is not None:
        _validate_ip_address(literal_ip, allow_lan=allow_lan)
        return url_str

    lookup_port = port if port is not None else (443 if scheme == "https" else 80)
    try:
        infos = socket.getaddrinfo(host, lookup_port, type=socket.SOCK_STREAM)
    except OSError as e:
        raise ValueError(f"Could not resolve hostname '{host}': {e}") from e

    if not infos:
        raise ValueError(f"Hostname '{host}' did not resolve to any IP address.")

    for _family, _socktype, _proto, _canonname, sockaddr in infos:
        ip_str = sockaddr[0].split("%", 1)[0]
        ip_obj = ipaddress.ip_address(ip_str)
        _validate_ip_address(ip_obj, allow_lan=allow_lan)

    return url_str


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """HTTPRedirectHandler that caps redirect hops, re-validates every
    redirect target with validate_network_url(), and strips sensitive
    headers on cross-origin redirects."""

    def __init__(self, allow_lan=False, max_redirects=MAX_DIRECT_SUB_REDIRECTS):
        self.allow_lan = bool(allow_lan)
        self.max_redirects = max(0, int(max_redirects))
        self.max_redirections = self.max_redirects

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        redirect_count = getattr(req, "_retrotube_redirects", 0) + 1
        if redirect_count > self.max_redirects:
            raise urllib.error.HTTPError(
                req.full_url,
                code,
                f"Too many redirects (max {self.max_redirects}).",
                headers,
                fp,
            )

        resolved_url = urllib.parse.urljoin(req.full_url, newurl)
        try:
            validate_network_url(resolved_url, allow_lan=self.allow_lan)
        except ValueError as e:
            raise urllib.error.URLError(f"Redirect blocked: {e}") from e

        new_req = super().redirect_request(req, fp, code, msg, headers, resolved_url)
        if new_req is None:
            return None

        new_req._retrotube_redirects = redirect_count
        if _url_origin(req.full_url) != _url_origin(resolved_url):
            for hdr_dict in (new_req.headers, new_req.unredirected_hdrs):
                for key in list(hdr_dict.keys()):
                    if key.lower() in _SENSITIVE_REDIRECT_HEADERS:
                        del hdr_dict[key]
        return new_req


def resolve_concurrent_fragments(raw_val):
    """Resolve optional concurrent_fragments override clamped to 1..32,
    falling back to CONCURRENT_FRAGMENTS."""
    if raw_val is None or isinstance(raw_val, bool):
        return CONCURRENT_FRAGMENTS
    try:
        return max(1, min(32, int(raw_val)))
    except (TypeError, ValueError):
        return CONCURRENT_FRAGMENTS


def sanitize_http_headers(raw_headers):
    """Return a clean dict of non-empty string HTTP headers, or None."""
    if not isinstance(raw_headers, dict):
        return None
    cleaned = {}
    for k, v in raw_headers.items():
        if not isinstance(k, str) or v is None:
            continue
        key = k.strip()
        val = str(v).strip()
        if not key or not val:
            continue
        if any(c in key or c in val for c in ("\r", "\n")):
            continue
        cleaned[key] = val
    return cleaned or None


def sanitize_filename_stem(text, max_len=150):
    """Sanitize an untrusted string into a safe filename stem."""
    if not text or not isinstance(text, str):
        return ""
    cleaned = INVALID_FILENAME_CHARS_RE.sub("_", text.strip())
    cleaned = re.sub(r"\s+", " ", cleaned).strip(" .")
    if not cleaned or set(cleaned) <= {"_", "."}:
        return ""
    if cleaned.upper() in WINDOWS_RESERVED_NAMES:
        cleaned = f"{cleaned}_"
    # Cap UTF-8 byte length cleanly so we stay within filesystem limits.
    encoded = cleaned.encode("utf-8")
    if len(encoded) > max_len:
        cleaned = encoded[:max_len].decode("utf-8", errors="ignore").rstrip(" .")
    return cleaned


def is_generic_title(title, url=None):
    """Return True if a yt-dlp extracted title is empty, a generic
    stream name (index/master/playlist/video/stream/media/audio), or
    just the raw URL filename stem."""
    if not title or not isinstance(title, str) or not title.strip():
        return True
    norm = title.strip().lower()
    norm_stem = os.path.splitext(norm)[0]
    if norm in GENERIC_TITLES or norm_stem in GENERIC_TITLES:
        return True
    if url and isinstance(url, str):
        try:
            path = urllib.parse.unquote(urllib.parse.urlparse(url).path or "")
            base = os.path.basename(path).strip().lower()
            url_stem = os.path.splitext(base)[0].strip().lower()
            if base and (norm == base or (url_stem and norm == url_stem)):
                return True
        except Exception:
            pass
    return False


def _restrict_windows_acl(path_str):
    """Best-effort restriction of directory ACL on Windows to current user."""
    if os.name != "nt":
        return
    norm = os.path.normcase(os.path.abspath(str(path_str)))
    with _ACL_LOCK:
        if norm in _ACL_RESTRICTED_DIRS:
            return
        _ACL_RESTRICTED_DIRS.add(norm)
    user = os.environ.get("USERNAME")
    icacls = shutil.which("icacls")
    if not user or not icacls:
        return
    try:
        subprocess.run(
            [icacls, str(path_str), "/inheritance:r", "/grant:r", f"{user}:(OI)(CI)F"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=5,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        pass


def _get_cookie_temp_dir():
    """Return a user-restricted temporary directory path for ephemeral cookie files."""
    if os.name != "nt":
        uid = os.getuid() if hasattr(os, "getuid") else "user"
        cookie_dir = os.path.join(tempfile.gettempdir(), f"retrotube_cookies_{uid}")
        os.makedirs(cookie_dir, exist_ok=True)
        try:
            os.chmod(cookie_dir, 0o700)
        except OSError:
            pass
        return cookie_dir

    candidates = []
    local_app_data = os.environ.get("LOCALAPPDATA")
    if local_app_data:
        candidates.append(os.path.join(local_app_data, "RetroTubeDownloader", "tmp"))
    candidates.append(os.path.join(tempfile.gettempdir(), "RetroTubeDownloader_tmp"))

    for cand in candidates:
        try:
            os.makedirs(cand, exist_ok=True)
            _restrict_windows_acl(cand)
            # Probe writability (handles read-only LOCALAPPDATA in sandboxes).
            test_fd, test_path = tempfile.mkstemp(prefix=".rt_probe_", dir=cand)
            os.close(test_fd)
            try:
                os.remove(test_path)
            except OSError:
                pass
            return cand
        except OSError:
            continue
    return tempfile.gettempdir()


def create_temp_cookiefile(cookies):
    """Write a list of Chrome cookie dicts to a temporary Netscape cookie
    file in a user-restricted temp directory and return its path, or None
    if there are no valid cookies.

    Cookie values are never logged. Callers MUST delete the returned path
    in a finally block via remove_temp_cookiefile()."""
    if not isinstance(cookies, list) or not cookies:
        return None

    lines = []
    for c in cookies:
        if not isinstance(c, dict):
            continue
        domain = c.get("domain")
        name = c.get("name")
        value = c.get("value")
        if not isinstance(domain, str) or not isinstance(name, str) or value is None:
            continue
        domain = domain.strip()
        name = name.strip()
        val_str = str(value)
        path = c.get("path")
        path_str = path.strip() if isinstance(path, str) and path.strip() else "/"
        if not domain or not name:
            continue
        # Reject control/delimiter chars that could corrupt Netscape format.
        if any(
            ch in field
            for field in (domain, path_str, name, val_str)
            for ch in ("\t", "\r", "\n")
        ):
            continue

        include_subdomains = "TRUE" if domain.startswith(".") else "FALSE"
        secure = "TRUE" if c.get("secure") else "FALSE"
        exp = c.get("expirationDate")
        try:
            expires = str(int(float(exp))) if exp is not None and float(exp) > 0 else "0"
        except (TypeError, ValueError):
            expires = "0"

        domain_col = f"#HttpOnly_{domain}" if c.get("httpOnly") else domain
        lines.append(
            f"{domain_col}\t{include_subdomains}\t{path_str}\t{secure}\t{expires}\t{name}\t{val_str}\n"
        )

    if not lines:
        return None

    cookie_dir = _get_cookie_temp_dir()
    tmp = tempfile.NamedTemporaryFile(
        mode="w",
        prefix="rt_cookie_",
        suffix=".txt",
        dir=str(cookie_dir),
        delete=False,
        encoding="utf-8",
    )
    tmp_path = tmp.name
    try:
        if os.name != "nt":
            try:
                os.chmod(tmp_path, 0o600)
            except OSError:
                pass
        tmp.write("# Netscape HTTP Cookie File\n")
        tmp.writelines(lines)
        tmp.flush()
    except Exception:
        tmp.close()
        remove_temp_cookiefile(tmp_path)
        raise
    else:
        tmp.close()
    return tmp_path


def remove_temp_cookiefile(path):
    """Best-effort secure overwrite and deletion of an ephemeral cookie file."""
    if not path:
        return
    try:
        if os.path.exists(path):
            try:
                size = os.path.getsize(path)
                if size > 0:
                    with open(path, "r+b") as f:
                        f.seek(0)
                        f.write(b"\x00" * size)
                        f.flush()
            except OSError:
                pass
            os.remove(path)
    except OSError:
        pass


def build_cookie_header(cookies, url):
    """Build an HTTP Cookie header string from Chrome cookie dicts that
    match the target URL's host, path, and scheme. Never logs values."""
    if not isinstance(cookies, list) or not cookies or not url:
        return None
    try:
        parsed = urllib.parse.urlparse(url)
    except Exception:
        return None
    req_host = (parsed.hostname or "").lower()
    req_path = parsed.path or "/"
    is_https = parsed.scheme.lower() == "https"
    if not req_host:
        return None

    now = time.time()
    pairs = []
    for c in cookies:
        if not isinstance(c, dict):
            continue
        domain = c.get("domain")
        name = c.get("name")
        value = c.get("value")
        if not isinstance(domain, str) or not isinstance(name, str) or value is None:
            continue
        c_domain = domain.strip().lower()
        name_str = name.strip()
        val_str = str(value)
        if not c_domain or not name_str:
            continue
        if any(ch in name_str or ch in val_str for ch in ("\r", "\n")):
            continue

        if c.get("secure") and not is_https:
            continue

        exp = c.get("expirationDate")
        if exp is not None:
            try:
                exp_f = float(exp)
                if exp_f > 0 and exp_f < now:
                    continue
            except (TypeError, ValueError):
                pass

        if c_domain.startswith("."):
            bare = c_domain.lstrip(".")
            if not (req_host == bare or req_host.endswith("." + bare)):
                continue
        else:
            if req_host != c_domain:
                continue

        c_path = c.get("path")
        c_path = c_path.strip() if isinstance(c_path, str) and c_path.strip() else "/"
        if c_path != "/":
            prefix = c_path if c_path.endswith("/") else c_path + "/"
            if req_path != c_path and not req_path.startswith(prefix):
                continue

        pairs.append(f"{name_str}={val_str}")

    return "; ".join(pairs) if pairs else None


def _js_runtime_opts():
    """Enable every JS runtime supported by the installed yt-dlp (deno,
    node, bun, quickjs) using the locally installed yt-dlp-ejs package.
    Remote JS component fetching (ejs:github) is disabled by default and
    only enabled when RETROTUBE_ALLOW_REMOTE_EJS=1 is explicitly set."""
    opts = {}
    try:
        from yt_dlp.YoutubeDL import supported_js_runtimes
        opts["js_runtimes"] = {name: {} for name in supported_js_runtimes.value}
        if os.environ.get("RETROTUBE_ALLOW_REMOTE_EJS") == "1":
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


def base_opts(job, req=None, target_dir=None):
    ffmpeg_loc = find_ffmpeg()
    req = req or {}
    if target_dir is None:
        target_dir = resolve_download_dir(req.get("download_dir"))
    concurrent_frags = resolve_concurrent_fragments(req.get("concurrent_fragments"))
    http_headers = sanitize_http_headers(req.get("http_headers"))
    title_hint = sanitize_filename_stem(req.get("title_hint"))
    url = req.get("url")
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
        "outtmpl": str(target_dir / "%(title).150B.%(ext)s"),
        # Download performance & integrity defaults:
        # - concurrent_fragment_downloads + 64KB buffer keep HLS/DASH fast.
        # - skip_unavailable_fragments=False ensures yt-dlp never silently
        #   drops failed segments and merges a video with missing seconds.
        # - exponential retry_sleep_functions let transient 429/503/network
        #   blips and Windows file-access locks recover instead of burning
        #   all retries in milliseconds.
        "concurrent_fragment_downloads": concurrent_frags,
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
        "match_filter": make_cancel_check(job, title_hint=title_hint, url=url),
        **_js_runtime_opts(),
    }
    if http_headers:
        opts["http_headers"] = http_headers
    if ffmpeg_loc:
        opts["ffmpeg_location"] = ffmpeg_loc
    return opts, ffmpeg_loc


def make_cancel_check(job, title_hint=None, url=None):
    safe_hint = sanitize_filename_stem(title_hint) if title_hint else ""

    def check(info_dict, *, incomplete=False):
        if job["cancel_event"].is_set():
            raise DownloadCancelled("Download cancelled by user.")
        if (
            not incomplete
            and safe_hint
            and isinstance(info_dict, dict)
            and is_generic_title(
                info_dict.get("title"),
                url or info_dict.get("webpage_url") or info_dict.get("url"),
            )
        ):
            info_dict["title"] = safe_hint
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
    """Wraps a worker function so concurrent downloads are capped via
    DOWNLOAD_SEMAPHORE, DownloadCancelled -> cleanup + 'cancelled',
    other exceptions -> error, and the job is dropped from memory when done."""
    with ACTIVE_JOBS_LOCK:
        active_count = len(ACTIVE_JOBS)
    if active_count > MAX_QUEUED_DOWNLOADS:
        unregister_job(req_id)
        send_error(
            req_id,
            f"Too many concurrent/queued downloads (limit {MAX_QUEUED_DOWNLOADS}). "
            "Wait for an active download to finish and try again.",
        )
        return

    def runner():
        job = get_job(req_id)
        acquired = False
        try:
            while not acquired:
                if job and job["cancel_event"].is_set():
                    raise DownloadCancelled("Download cancelled by user.")
                acquired = DOWNLOAD_SEMAPHORE.acquire(timeout=0.2)
            if job and job["cancel_event"].is_set():
                raise DownloadCancelled("Download cancelled by user.")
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
            if acquired:
                DOWNLOAD_SEMAPHORE.release()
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

def _detect_media_streams(info):
    """Return (has_video, has_audio) booleans from a yt-dlp info dict."""
    formats = info.get("formats") or []
    entries = formats if formats else [info]
    has_video = False
    has_audio = False
    for f in entries:
        if not isinstance(f, dict):
            continue
        vc = f.get("vcodec")
        ac = f.get("acodec")
        ext = (f.get("ext") or "").lower()
        height = f.get("height")
        abr = f.get("abr")

        if vc not in (None, "none"):
            has_video = True
        elif vc is None and (height or ext in VIDEO_EXTS):
            has_video = True

        if ac not in (None, "none"):
            has_audio = True
        elif ac is None and (
            abr
            or ext in AUDIO_EXTS
            or (vc is None and ext in VIDEO_EXTS)
            or (vc is None and height)
        ):
            has_audio = True
    return has_video, has_audio


def probe(req):
    req_id = req.get("id")
    url = req.get("url")
    if not url:
        send_error(req_id, "No URL provided to probe.")
        return
    try:
        url = validate_network_url(url, allow_lan=_resolve_allow_lan(req))
    except ValueError as e:
        send_error(req_id, str(e))
        return
    if not require_ytdlp(req_id):
        return

    opts = {
        "quiet": True, "no_warnings": True, "noplaylist": True,
        # Prevent yt-dlp from crawling dozens/hundreds of entries when a feed,
        # channel, or playlist URL is probed by mistake; single items still get
        # full format & subtitle extraction.
        "extract_flat": "in_playlist",
        "playlistend": 1,
        "socket_timeout": 15,
        "noprogress": True, "logtostderr": True,
        "skip_download": True,
        **_js_runtime_opts(),
    }
    http_headers = sanitize_http_headers(req.get("http_headers"))
    if http_headers:
        opts["http_headers"] = http_headers

    cookiefile = create_temp_cookiefile(req.get("cookies"))
    info = None
    err = None
    try:
        if cookiefile:
            opts["cookiefile"] = cookiefile
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)
    except Exception as e:
        err = f"Could not read video info: {e}"
    finally:
        remove_temp_cookiefile(cookiefile)

    if err is not None:
        send_error(req_id, err)
        return

    if not isinstance(info, dict):
        send_error(req_id, "Could not read media info for this URL.")
        return

    if info.get("_type") in ("playlist", "multi_video") and req.get("reject_playlist"):
        send_error(req_id, "URL is a feed or playlist, not a single media item.")
        return

    formats = info.get("formats") or []
    heights = sorted({
        f.get("height") for f in formats
        if f.get("height") and f.get("vcodec") != "none"
    }, reverse=True)
    if not heights and info.get("height") and info.get("vcodec") != "none":
        heights = [info.get("height")]

    has_video, has_audio = _detect_media_streams(info)

    title = info.get("title")
    raw_hint = req.get("title_hint")
    hint_text = raw_hint.strip() if isinstance(raw_hint, str) else ""
    if hint_text and is_generic_title(title, url):
        title = hint_text

    send_message({
        "id": req_id,
        "type": "info",
        "title": title,
        "thumbnail": info.get("thumbnail"),
        "duration_string": info.get("duration_string"),
        "extractor": info.get("extractor_key") or info.get("extractor"),
        "video_heights": heights,
        "has_video": has_video,
        "has_audio": has_audio,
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
    try:
        url = validate_network_url(url, allow_lan=_resolve_allow_lan(req))
    except ValueError as e:
        send_error(req_id, str(e))
        return
    if not require_ytdlp(req_id):
        return

    opts = {
        "quiet": True, "no_warnings": True,
        "noplaylist": False,          # allow playlist extraction
        "extract_flat": "in_playlist",  # list entries, don't resolve formats
        "socket_timeout": 15,
        "noprogress": True, "logtostderr": True,
        "skip_download": True,
        **_js_runtime_opts(),
    }
    http_headers = sanitize_http_headers(req.get("http_headers"))
    if http_headers:
        opts["http_headers"] = http_headers

    cookiefile = create_temp_cookiefile(req.get("cookies"))
    info = None
    err = None
    try:
        if cookiefile:
            opts["cookiefile"] = cookiefile
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)
    except Exception as e:
        err = f"Could not read playlist info: {e}"
    finally:
        remove_temp_cookiefile(cookiefile)

    if err is not None:
        send_error(req_id, err)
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


def _normalize_video_format(raw_fmt):
    if isinstance(raw_fmt, str):
        norm = raw_fmt.strip().lower()
        if norm in VALID_VIDEO_FORMATS:
            return norm
    return "mp4"


def _normalize_audio_format(raw_fmt):
    if isinstance(raw_fmt, str):
        norm = raw_fmt.strip().lower()
        if norm in VALID_AUDIO_FORMATS:
            return norm
    return "mp3"


def _normalize_audio_quality(raw_quality):
    if raw_quality is None or isinstance(raw_quality, bool):
        return "best"
    if isinstance(raw_quality, int):
        norm = str(raw_quality)
    elif isinstance(raw_quality, str):
        norm = raw_quality.strip().lower()
        if norm.endswith("k"):
            norm = norm[:-1]
    else:
        return "best"
    if norm in VALID_AUDIO_QUALITIES:
        return norm
    return "best"


def _normalize_video_height(raw_height):
    """Normalize height to a positive int or None (meaning 'best')."""
    if raw_height is None or isinstance(raw_height, bool):
        return None
    if isinstance(raw_height, str):
        s = raw_height.strip().lower()
        if not s or s == "best":
            return None
        if s.endswith("p"):
            s = s[:-1]
        try:
            val = int(s)
            return val if val > 0 else None
        except ValueError:
            return None
    try:
        val = int(raw_height)
        return val if val > 0 else None
    except (TypeError, ValueError):
        return None


def _build_video_format_selector(video_format, height_int):
    h = f"[height<={height_int}]" if height_int else ""
    parts = []
    if video_format == "mp4":
        parts.extend([
            f"bestvideo{h}[ext=mp4]+bestaudio[ext=m4a]",
            f"bestvideo{h}+bestaudio",
            f"bestvideo{h}",
        ])
    elif video_format == "webm":
        parts.extend([
            f"bestvideo{h}[ext=webm]+bestaudio[ext=webm]",
            f"bestvideo{h}[ext=webm]+bestaudio",
            f"bestvideo{h}+bestaudio",
            f"bestvideo{h}",
        ])
    else:  # mkv
        parts.extend([
            f"bestvideo{h}+bestaudio",
            f"bestvideo{h}",
        ])
    if h:
        parts.append(f"best{h}")
    parts.append("best")
    return "/".join(parts)


def download_video(req):
    req_id = req.get("id")
    url = req.get("url")
    if not url:
        send_error(req_id, "download_video requires a 'url'.")
        return
    try:
        url = validate_network_url(url, allow_lan=_resolve_allow_lan(req))
    except ValueError as e:
        send_error(req_id, str(e))
        return
    if not require_ytdlp(req_id):
        return

    video_format = _normalize_video_format(req.get("video_format"))
    height_int = _normalize_video_height(req.get("height"))

    job = register_job(req_id, "video")
    target_dir = resolve_download_dir(req.get("download_dir"))
    opts, ffmpeg_loc = base_opts(job, req, target_dir=target_dir)
    if not ffmpeg_loc:
        unregister_job(req_id)
        send_error(req_id, "ffmpeg was not found. Install it and make sure it's on your PATH.")
        return

    fmt = _build_video_format_selector(video_format, height_int)
    suffix = f"_{height_int}p" if height_int else ""
    opts.update({
        "format": fmt,
        "merge_output_format": video_format,
        "outtmpl": str(target_dir / f"%(title).150B{suffix}.%(ext)s"),
        "progress_hooks": [make_progress_hook(req_id, "video", job)],
        "postprocessor_hooks": [make_postprocessor_hook(req_id, job)],
    })

    ext_order = [video_format] + [e for e in VALID_VIDEO_FORMATS if e != video_format]

    def work():
        if job["cancel_event"].is_set():
            raise DownloadCancelled("Download cancelled by user.")
        cookiefile = create_temp_cookiefile(req.get("cookies"))
        try:
            if cookiefile:
                opts["cookiefile"] = cookiefile
            with yt_dlp.YoutubeDL(opts) as ydl:
                info = ydl.extract_info(url, download=True)
                filepath = ydl.prepare_filename(info)
                base, _ = os.path.splitext(filepath)
                final = None
                for ext in ext_order:
                    cand = base + "." + ext
                    if os.path.exists(cand):
                        final = cand
                        break
                filepath = final or filepath
        finally:
            remove_temp_cookiefile(cookiefile)
        send_message({"id": req_id, "type": "finished", "filepath": filepath})

    run_job_in_thread(req_id, work)


def download_audio(req):
    req_id = req.get("id")
    url = req.get("url")
    audio_format = _normalize_audio_format(req.get("format"))
    quality = _normalize_audio_quality(req.get("quality"))
    if not url:
        send_error(req_id, "download_audio requires a 'url'.")
        return
    try:
        url = validate_network_url(url, allow_lan=_resolve_allow_lan(req))
    except ValueError as e:
        send_error(req_id, str(e))
        return
    if not require_ytdlp(req_id):
        return

    job = register_job(req_id, "audio")
    target_dir = resolve_download_dir(req.get("download_dir"))
    opts, ffmpeg_loc = base_opts(job, req, target_dir=target_dir)
    if not ffmpeg_loc:
        unregister_job(req_id)
        send_error(req_id, "ffmpeg was not found. Install it and make sure it's on your PATH.")
        return

    preferred_quality = "0" if quality == "best" else str(quality)
    quality_suffix = "" if (quality == "best" or audio_format == "wav") else f"_{quality}k"
    if audio_format == "opus" and preferred_quality.isdigit() and int(preferred_quality) > OPUS_MAX_KBPS:
        send_log(
            f"Opus is capped at {OPUS_MAX_KBPS} kbps: higher rates fail on mono "
            "sources and add nothing audible."
        )
        quality = preferred_quality = str(OPUS_MAX_KBPS)
        quality_suffix = f"_{OPUS_MAX_KBPS}k"
    postprocessors, write_thumbnail, notice = build_audio_postprocessors(
        audio_format, preferred_quality
    )
    if notice:
        send_log(notice)
    opts.update({
        "format": "bestaudio/best",
        "outtmpl": str(target_dir / f"%(title).150B{quality_suffix}.%(ext)s"),
        "writethumbnail": write_thumbnail,
        "postprocessors": postprocessors,
        "progress_hooks": [make_progress_hook(req_id, "audio", job)],
        "postprocessor_hooks": [make_postprocessor_hook(req_id, job)],
    })

    def work():
        if job["cancel_event"].is_set():
            raise DownloadCancelled("Download cancelled by user.")
        cookiefile = create_temp_cookiefile(req.get("cookies"))
        try:
            if cookiefile:
                opts["cookiefile"] = cookiefile
            with yt_dlp.YoutubeDL(opts) as ydl:
                info = ydl.extract_info(url, download=True)
                base, _ = os.path.splitext(ydl.prepare_filename(info))
                filepath = f"{base}.{audio_format}"
                note = audio_quality_note(info, audio_format, quality)
                if note:
                    send_log(note)
        finally:
            remove_temp_cookiefile(cookiefile)
        send_message({"id": req_id, "type": "finished", "filepath": filepath})

    run_job_in_thread(req_id, work)


def download_subtitle(req):
    req_id = req.get("id")
    url = req.get("url")
    raw_lang = req.get("lang") or req.get("sub_lang")
    lang = _safe_sub_lang(raw_lang, default="en") if raw_lang is not None else "en"
    sub_format = _normalize_sub_format(req.get("sub_format"))
    auto = req.get("auto")
    if auto is None:
        auto = req.get("sub_auto", False)
    auto = bool(auto)

    if not url:
        send_error(req_id, "download_subtitle requires a 'url'.")
        return
    try:
        url = validate_network_url(url, allow_lan=_resolve_allow_lan(req))
    except ValueError as e:
        send_error(req_id, str(e))
        return
    if not require_ytdlp(req_id):
        return

    job = register_job(req_id, "subtitles")
    target_dir = resolve_download_dir(req.get("download_dir"))
    opts, ffmpeg_loc = base_opts(job, req, target_dir=target_dir)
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
        cookiefile = create_temp_cookiefile(req.get("cookies"))
        try:
            if cookiefile:
                opts["cookiefile"] = cookiefile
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
        finally:
            remove_temp_cookiefile(cookiefile)

        _assert_within_dir(filepath, target_dir)
        clamp_subtitle_overlaps(filepath)
        send_message({"id": req_id, "type": "finished", "filepath": filepath})

    run_job_in_thread(req_id, work)


def _detect_subtitle_ext(url, content_type=None, head_bytes=b"", fallback="srt"):
    """Infer the source subtitle extension from URL path, Content-Type,
    or leading file bytes."""
    ext_map = {
        "vtt": "vtt",
        "webvtt": "vtt",
        "srt": "srt",
        "ass": "ass",
        "ssa": "ass",
        "ttml": "ttml",
        "dfxp": "ttml",
        "sbv": "sbv",
        "lrc": "lrc",
    }
    try:
        path = urllib.parse.urlparse(url).path or ""
        url_ext = os.path.splitext(path)[1].lstrip(".").lower()
        if url_ext in ext_map:
            return ext_map[url_ext]
    except Exception:
        pass

    ct = (content_type or "").lower()
    if "vtt" in ct:
        return "vtt"
    if "subrip" in ct or "x-srt" in ct or "text/srt" in ct:
        return "srt"
    if "ttml" in ct:
        return "ttml"
    if "x-ssa" in ct or "x-ass" in ct:
        return "ass"

    if head_bytes:
        try:
            text = head_bytes.decode("utf-8-sig", errors="ignore").lstrip()
            upper = text.upper()
            if upper.startswith("WEBVTT"):
                return "vtt"
            if "[SCRIPT INFO]" in upper:
                return "ass"
            if "<TT" in upper and ("</TT>" in upper or "XMLNS" in upper or "<BODY" in upper or "<P" in upper):
                return "ttml"
            if "-->" in text:
                return "srt"
        except Exception:
            pass

    return fallback


def _safe_sub_lang(raw_lang, default="und"):
    if not isinstance(raw_lang, str):
        return default
    cleaned = re.sub(r"[^A-Za-z0-9_-]+", "_", raw_lang.strip()).strip("._-")
    return cleaned[:32] if cleaned else default


def _normalize_sub_format(raw_fmt):
    if isinstance(raw_fmt, str):
        norm = raw_fmt.strip().lower()
        if norm in VALID_SUB_FORMATS:
            return norm
    return "srt"


_BINARY_MAGIC_PREFIXES = (
    b"\x7fELF",
    b"MZ",
    b"\x89PNG\r\n\x1a\n",
    b"\xff\xd8\xff",
    b"GIF87a",
    b"GIF89a",
    b"PK\x03\x04",
    b"%PDF-",
    b"\x1f\x8b",
    b"OggS",
    b"fLaC",
    b"ID3",
    b"\x1a\x45\xdf\xa3",
    b"RIFF",
)


def _validate_direct_subtitle_payload(head_bytes):
    """Reject empty files, binary payloads, and fake playlists/concat scripts
    before passing downloaded data to ffmpeg or saving it as a subtitle."""
    if not head_bytes or not head_bytes.strip():
        raise ValueError("Downloaded subtitle file is empty.")

    for magic in _BINARY_MAGIC_PREFIXES:
        if head_bytes.startswith(magic):
            raise ValueError("Downloaded file appears to be binary, not a text subtitle.")
    if len(head_bytes) >= 8 and head_bytes[4:8] == b"ftyp":
        raise ValueError("Downloaded file appears to be a media container, not a subtitle.")

    is_utf16 = head_bytes.startswith((b"\xff\xfe", b"\xfe\xff"))
    if not is_utf16 and b"\x00" in head_bytes:
        raise ValueError("Downloaded file contains null bytes and does not appear to be a text subtitle.")

    encoding = "utf-16" if is_utf16 else "utf-8-sig"
    text = head_bytes.decode(encoding, errors="replace")
    upper_lines = [ln.strip().upper() for ln in text.splitlines() if ln.strip()]
    if not upper_lines:
        raise ValueError("Downloaded subtitle file contains no text.")

    first_line = upper_lines[0]
    if first_line.startswith("<!DOCTYPE HTML") or first_line.startswith("<HTML"):
        raise ValueError("Downloaded file appears to be an HTML page, not a subtitle.")

    for ln in upper_lines[:20]:
        if ln.startswith("#EXTM3U") or ln.startswith("#EXT-X-") or ln.startswith("FFCONCAT"):
            raise ValueError("Rejected playlist/concat file masquerading as a subtitle.")


def download_direct_subtitle(req):
    """Download a direct subtitle URL (<track> or sniffed .vtt/.srt/.ass/.ttml)
    via urllib.request with SSRF-safe redirects and forwarded headers/cookies,
    convert via restricted ffmpeg if needed, clamp cue overlaps, and save to
    <target_dir>/<safe_title>.<lang>.<sub_format> without silent overwrite."""
    req_id = req.get("id")
    url = req.get("url")
    if not url:
        send_error(req_id, "download_direct_subtitle requires a 'url'.")
        return

    allow_lan = _resolve_allow_lan(req)
    try:
        url = validate_network_url(url, allow_lan=allow_lan)
    except ValueError as e:
        send_error(req_id, str(e))
        return

    parsed = urllib.parse.urlparse(url)
    lang = _safe_sub_lang(req.get("lang") or req.get("sub_lang") or "und")
    sub_format = _normalize_sub_format(req.get("sub_format"))
    target_dir = resolve_download_dir(req.get("download_dir"))
    http_headers = sanitize_http_headers(req.get("http_headers")) or {}
    cookies = req.get("cookies")

    safe_title = sanitize_filename_stem(req.get("title_hint"))
    if not safe_title:
        url_base = os.path.basename(urllib.parse.unquote(parsed.path or ""))
        safe_title = sanitize_filename_stem(os.path.splitext(url_base)[0])
    if not safe_title:
        safe_title = "subtitle"

    raw_final_path = _assert_within_dir(target_dir / f"{safe_title}.{lang}.{sub_format}", target_dir)
    job = register_job(req_id, "subtitles")

    def work():
        src_tmp_path = None
        conv_tmp_path = None
        final_path = None
        try:
            if job["cancel_event"].is_set():
                raise DownloadCancelled("Download cancelled by user.")

            req_headers = dict(http_headers)
            cookie_hdr = build_cookie_header(cookies, url)
            if cookie_hdr and not any(k.lower() == "cookie" for k in req_headers):
                req_headers["Cookie"] = cookie_hdr

            send_message({
                "id": req_id,
                "type": "progress",
                "status": "downloading",
                "stage": "subtitles",
                "percent": 0,
                "speed": None,
                "eta": None,
            })

            request = urllib.request.Request(url, headers=req_headers)
            opener = urllib.request.build_opener(
                _SafeRedirectHandler(allow_lan=allow_lan, max_redirects=MAX_DIRECT_SUB_REDIRECTS)
            )
            last_sent = time.monotonic()
            downloaded = 0

            with opener.open(request, timeout=30) as resp:
                resp_headers = getattr(resp, "headers", None)
                content_type = resp_headers.get("Content-Type") if resp_headers else None
                content_length = None
                if resp_headers:
                    raw_cl = resp_headers.get("Content-Length")
                    try:
                        content_length = int(raw_cl) if raw_cl else None
                    except (TypeError, ValueError):
                        content_length = None
                if content_length is not None and content_length > MAX_DIRECT_SUB_BYTES:
                    raise ValueError(
                        f"Subtitle file is too large ({content_length} bytes; max {MAX_DIRECT_SUB_BYTES} bytes)."
                    )

                first_chunk = resp.read(16384)
                if job["cancel_event"].is_set():
                    raise DownloadCancelled("Download cancelled by user.")
                if len(first_chunk) > MAX_DIRECT_SUB_BYTES:
                    raise ValueError(
                        f"Subtitle file exceeded maximum size of {MAX_DIRECT_SUB_BYTES} bytes."
                    )

                _validate_direct_subtitle_payload(first_chunk)

                src_ext = _detect_subtitle_ext(
                    url, content_type=content_type, head_bytes=first_chunk, fallback=sub_format
                )

                src_tmp = tempfile.NamedTemporaryFile(
                    mode="wb",
                    prefix=".retrotube_sub_",
                    suffix=f".{src_ext}",
                    dir=str(target_dir),
                    delete=False,
                )
                src_tmp_path = src_tmp.name
                job["tmp_files"].add(src_tmp_path)

                with src_tmp:
                    chunk = first_chunk
                    while chunk:
                        if job["cancel_event"].is_set():
                            raise DownloadCancelled("Download cancelled by user.")
                        if downloaded + len(chunk) > MAX_DIRECT_SUB_BYTES:
                            raise ValueError(
                                f"Subtitle file exceeded maximum size of {MAX_DIRECT_SUB_BYTES} bytes."
                            )
                        src_tmp.write(chunk)
                        downloaded += len(chunk)
                        now = time.monotonic()
                        if now - last_sent >= PROGRESS_INTERVAL_SEC:
                            last_sent = now
                            pct = (downloaded / content_length * 100) if content_length else None
                            send_message({
                                "id": req_id,
                                "type": "progress",
                                "status": "downloading",
                                "stage": "subtitles",
                                "percent": pct,
                                "speed": None,
                                "eta": None,
                            })
                        chunk = resp.read(16384)

            if job["cancel_event"].is_set():
                raise DownloadCancelled("Download cancelled by user.")

            send_message({
                "id": req_id,
                "type": "progress",
                "status": "processing",
                "stage": "finalizing",
                "percent": 100,
                "speed": None,
                "eta": None,
            })

            if src_ext == sub_format:
                with _FINALIZE_FILE_LOCK:
                    final_path = str(_assert_within_dir(_unique_filepath(raw_final_path), target_dir))
                    try:
                        os.replace(src_tmp_path, final_path)
                    except OSError:
                        shutil.move(src_tmp_path, final_path)
                    src_tmp_path = None
            else:
                ffmpeg_loc = find_ffmpeg()
                if not ffmpeg_loc:
                    raise RuntimeError(
                        "ffmpeg was not found. Install it and make sure it's on your PATH."
                    )
                conv_tmp = tempfile.NamedTemporaryFile(
                    mode="wb",
                    prefix=".retrotube_sub_conv_",
                    suffix=f".{sub_format}",
                    dir=str(target_dir),
                    delete=False,
                )
                conv_tmp_path = conv_tmp.name
                conv_tmp.close()
                job["tmp_files"].add(conv_tmp_path)

                ffmpeg_cmd = [
                    ffmpeg_loc,
                    "-y",
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-protocol_whitelist",
                    "file",
                ]
                in_fmt = _FFMPEG_SUB_INPUT_FORMATS.get(src_ext)
                if in_fmt:
                    ffmpeg_cmd.extend(["-f", in_fmt])
                ffmpeg_cmd.extend(["-i", src_tmp_path, conv_tmp_path])

                proc = subprocess.Popen(
                    ffmpeg_cmd,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.PIPE,
                )
                stderr_bytes = b""
                deadline = time.monotonic() + FFMPEG_SUB_TIMEOUT_SEC
                while True:
                    if job["cancel_event"].is_set():
                        proc.terminate()
                        try:
                            proc.communicate(timeout=3)
                        except subprocess.TimeoutExpired:
                            proc.kill()
                            proc.communicate()
                        raise DownloadCancelled("Download cancelled by user.")
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        proc.terminate()
                        try:
                            proc.communicate(timeout=3)
                        except subprocess.TimeoutExpired:
                            proc.kill()
                            proc.communicate()
                        raise RuntimeError(
                            f"ffmpeg subtitle conversion timed out after {FFMPEG_SUB_TIMEOUT_SEC}s."
                        )
                    try:
                        _, stderr_bytes = proc.communicate(timeout=min(0.2, remaining))
                        break
                    except subprocess.TimeoutExpired:
                        continue

                if proc.returncode != 0:
                    err_text = (stderr_bytes or b"").decode("utf-8", errors="replace").strip()
                    raise RuntimeError(
                        f"ffmpeg subtitle conversion failed: {err_text or f'exit {proc.returncode}'}"
                    )

                if job["cancel_event"].is_set():
                    raise DownloadCancelled("Download cancelled by user.")

                with _FINALIZE_FILE_LOCK:
                    final_path = str(_assert_within_dir(_unique_filepath(raw_final_path), target_dir))
                    try:
                        os.replace(conv_tmp_path, final_path)
                    except OSError:
                        shutil.move(conv_tmp_path, final_path)
                    conv_tmp_path = None

            if job["cancel_event"].is_set():
                try:
                    if final_path and os.path.exists(final_path):
                        os.remove(final_path)
                except OSError:
                    pass
                raise DownloadCancelled("Download cancelled by user.")

            clamp_subtitle_overlaps(final_path)
        finally:
            for p in (src_tmp_path, conv_tmp_path):
                if p and os.path.exists(p):
                    try:
                        os.remove(p)
                    except OSError:
                        pass

        send_message({"id": req_id, "type": "finished", "filepath": final_path})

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
    "download_direct_subtitle": download_direct_subtitle,
    "cancel_job": cancel_job,
    "ping": ping,
}


# Actions that do blocking network extraction and must run off the main
# stdio loop thread so they never freeze downloads, cancels, or other probes.
THREADED_ACTIONS = {"probe", "probe_playlist"}


class _ExecutorTask:
    """Thin handle around a concurrent.futures.Future supporting Thread-like .join()."""

    def __init__(self, future):
        self.future = future

    def join(self, timeout=None):
        try:
            self.future.result(timeout=timeout)
        except Exception:
            pass

    def done(self):
        return self.future.done()

    def cancel(self):
        return self.future.cancel()

    def result(self, timeout=None):
        return self.future.result(timeout=timeout)


def _report_unhandled_error(req_id, exc):
    sys.stderr.write(
        f"[retrotube_host] Unhandled error for request {req_id}:\n{traceback.format_exc()}\n"
    )
    sys.stderr.flush()
    msg = str(exc).strip() or type(exc).__name__
    send_error(req_id, f"Unhandled error: {msg}")


def _dispatch_action(action, handler, req):
    if action in THREADED_ACTIONS:
        def runner():
            try:
                handler(req)
            except Exception as e:
                _report_unhandled_error(req.get("id"), e)
        future = PROBE_EXECUTOR.submit(runner)
        return _ExecutorTask(future)
    try:
        handler(req)
    except Exception as e:
        _report_unhandled_error(req.get("id"), e)
    return None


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
        except Exception as e:
            sys.stderr.write(
                f"[retrotube_host] Malformed message from extension:\n{traceback.format_exc()}\n"
            )
            sys.stderr.flush()
            send_log(f"Malformed message from extension: {e}")
            continue

        action = req.get("action")
        handler = ACTIONS.get(action)
        if handler is None:
            send_error(req.get("id"), f"Unknown action: {action}")
            continue

        _dispatch_action(action, handler, req)


if __name__ == "__main__":
    main()