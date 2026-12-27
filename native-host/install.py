#!/usr/bin/env python3
"""
install.py
=======================================================================
One-time installer that registers retrotube_host.py as a Native
Messaging host so Chromium-based browsers (Chrome, Chromium, Edge,
Brave, Vivaldi, Opera, ...) are allowed to launch it from the
RetroTube Downloader extension.

Usage
-----
    python install.py <EXTENSION_ID>
    python install.py <EXTENSION_ID> --python /custom/path/to/python3
    python install.py <EXTENSION_ID> --python /path/to/venv        # venv dir also works
    python install.py --uninstall

--python (macOS / Linux)
    Pins the interpreter the browser will use to run the bridge, so
    packages installed in a virtualenv (yt-dlp, ...) are found. Give it
    either the interpreter itself (/path/to/venv/bin/python) or the
    venv directory (/path/to/venv). A small launcher script,
    native-host/retrotube_host.sh, is generated that execs that exact
    interpreter; the browser is registered to start the launcher.

Where <EXTENSION_ID> is the ID shown for "RetroTube Downloader" on
chrome://extensions (or edge://extensions, brave://extensions, ...)
after you load the unpacked extension folder. See README.md for the
full walkthrough.
=======================================================================
"""

import argparse
import json
import os
import platform
import re
import shlex
import stat
import subprocess
import sys
from pathlib import Path

HOST_NAME = "com.retrotube.downloader"
HERE = Path(__file__).resolve().parent
HOST_SCRIPT = HERE / "retrotube_host.py"
UNIX_WRAPPER = HERE / "retrotube_host.sh"
MIN_PYTHON = (3, 9)
EXTENSION_ID_RE = re.compile(r"^[a-p]{32}$")
WINDOWS_BAT_FORBIDDEN_CHARS = set('\r\n"&|<>^%!')

# (vendor subpath fragments used on macOS/Linux, and registry subkeys on Windows)
BROWSER_TARGETS = [
    # label,          macOS Application Support folder,          Linux ~/.config folder,      Windows registry vendor path
    ("Google Chrome",  "Google/Chrome",                           "google-chrome",             r"Google\Chrome"),
    ("Chromium",        "Chromium",                                "chromium",                   r"Chromium"),
    ("Microsoft Edge",  "Microsoft Edge",                          "microsoft-edge",             r"Microsoft\Edge"),
    ("Brave",            "BraveSoftware/Brave-Browser",             "BraveSoftware/Brave-Browser", r"BraveSoftware\Brave-Browser"),
    ("Vivaldi",           "Vivaldi",                                 "vivaldi",                     r"Vivaldi"),
    ("Opera",              "com.operasoftware.Opera",                "opera",                       r"Opera Software\Opera Stable"),
]


def validate_extension_id(extension_id: str) -> str:
    """Validate that extension_id matches Chromium's 32-char a-p ID format."""
    if not isinstance(extension_id, str):
        raise ValueError("Extension ID must be a string.")
    cleaned = extension_id.strip()
    if not EXTENSION_ID_RE.fullmatch(cleaned):
        raise ValueError(
            f"Invalid extension ID '{extension_id}'. Expected 32 lowercase letters (a-p) "
            "as shown on chrome://extensions."
        )
    return cleaned


def _validate_windows_bat_path(path_str: str, label: str) -> str:
    """Ensure a file path is safe to interpolate into a Windows .bat wrapper
    and points to an existing regular file."""
    if not isinstance(path_str, str) or not path_str.strip():
        raise ValueError(f"{label} path must be a non-empty string.")
    if any(ch in WINDOWS_BAT_FORBIDDEN_CHARS for ch in path_str):
        raise ValueError(
            f"{label} path contains unsafe batch metacharacters: {path_str!r}"
        )
    p = Path(os.path.abspath(os.path.expanduser(path_str)))
    resolved_str = str(p)
    if any(ch in WINDOWS_BAT_FORBIDDEN_CHARS for ch in resolved_str):
        raise ValueError(
            f"{label} path contains unsafe batch metacharacters: {resolved_str!r}"
        )
    if not p.exists() or not p.is_file():
        raise ValueError(f"{label} not found or is not a file: {p}")
    return resolved_str


def resolve_windows_interpreter(python_arg: str) -> str:
    """Resolve and validate the Python interpreter path on Windows.
    Accepts an interpreter executable or a virtualenv directory."""
    if not isinstance(python_arg, str) or not python_arg.strip():
        raise ValueError("Python interpreter path must be a non-empty string.")
    if any(ch in WINDOWS_BAT_FORBIDDEN_CHARS for ch in python_arg):
        raise ValueError(
            f"Python interpreter path contains unsafe batch metacharacters: {python_arg!r}"
        )
    p = Path(os.path.abspath(os.path.expanduser(python_arg)))
    if p.is_dir():
        for candidate in ("Scripts/python.exe", "python.exe"):
            if (p / candidate).exists():
                p = p / candidate
                break
        else:
            raise ValueError(
                f"{p} is a directory but has no Scripts/python.exe (is it a virtualenv?)"
            )
    return _validate_windows_bat_path(str(p), "Python interpreter")


def build_manifest(path_to_executable: str, extension_id: str) -> dict:
    valid_id = validate_extension_id(extension_id)
    return {
        "name": HOST_NAME,
        "description": "RetroTube Downloader bridge to yt-dlp/ffmpeg",
        "path": path_to_executable,
        "type": "stdio",
        "allowed_origins": [f"chrome-extension://{valid_id}/"],
    }


def make_windows_wrapper(python_exe: str) -> Path:
    """Chrome on Windows needs an .exe/.bat, not a bare .py file."""
    safe_python = _validate_windows_bat_path(python_exe, "Python interpreter")
    safe_script = _validate_windows_bat_path(str(HOST_SCRIPT), "Host script")
    wrapper = HERE / "retrotube_host.bat"
    wrapper.write_text(
        "@echo off\r\n"
        f'"{safe_python}" "{safe_script}" %*\r\n',
        encoding="utf-8",
    )
    return wrapper


def resolve_unix_interpreter(python_arg: str) -> str:
    """Turn the --python value into an absolute path to an interpreter.

    Accepts the interpreter itself or a virtualenv directory (bin/python
    inside it is used). Raises ValueError with a readable message if it
    can't be used.

    Symlinks are deliberately NOT resolved. venv/bin/python is normally a
    symlink to the base interpreter, and Python only activates the venv's
    site-packages when it is launched *through the venv's own path*
    (that is how it finds pyvenv.cfg). Resolving the link would silently
    drop the venv.
    """
    p = Path(os.path.abspath(os.path.expanduser(python_arg)))
    if p.is_dir():
        for candidate in ("bin/python", "bin/python3"):
            if (p / candidate).exists():
                p = p / candidate
                break
        else:
            raise ValueError(f"{p} is a directory but has no bin/python or bin/python3 (is it a virtualenv?)")
    if not p.exists():
        raise ValueError(f"interpreter not found: {p}")
    if not os.access(p, os.X_OK):
        raise ValueError(f"interpreter is not executable: {p}")
    return str(p)


def check_interpreter(python_exe: str):
    """Run the interpreter once. Returns (python_version, yt_dlp_version_or_None),
    or None if it could not be executed at all."""
    probe = (
        "import sys\n"
        "print('%d.%d.%d' % sys.version_info[:3])\n"
        "try:\n"
        "    import yt_dlp.version as v\n"
        "    print(v.__version__)\n"
        "except ImportError:\n"
        "    print('')\n"
    )
    try:
        out = subprocess.run([python_exe, "-c", probe], capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.TimeoutExpired):
        return None
    if out.returncode != 0:
        return None
    lines = out.stdout.splitlines()
    if not lines:
        return None
    return lines[0], (lines[1] if len(lines) > 1 and lines[1] else None)


def make_unix_wrapper(python_exe: str) -> Path:
    """Write a tiny /bin/sh launcher that execs the chosen interpreter.

    Why a launcher instead of pointing the browser at retrotube_host.py:
    the browser runs the manifest's "path" directly, so the script's
    shebang (#!/usr/bin/env python3) would pick whatever python3 is on
    the browser's PATH -- never the venv. The launcher also makes the
    host independent of the script's own line endings/shebang.

    The file is always written with LF endings (a CRLF shell script
    fails with "bad interpreter").
    """
    content = (
        "#!/bin/sh\n"
        "# Generated by install.py -- re-run install.py to change the interpreter.\n"
        f"exec {shlex.quote(python_exe)} {shlex.quote(str(HOST_SCRIPT))} \"$@\"\n"
    )
    with open(UNIX_WRAPPER, "w", encoding="utf-8", newline="\n") as f:
        f.write(content)
    os.chmod(UNIX_WRAPPER, 0o700)
    return UNIX_WRAPPER


def install_unix(extension_id: str, python_exe: str):
    wrapper = make_unix_wrapper(python_exe)
    manifest = build_manifest(str(wrapper), extension_id)
    system = platform.system()
    written = []

    for label, mac_folder, linux_folder, _win in BROWSER_TARGETS:
        if system == "Darwin":
            base = Path.home() / "Library/Application Support" / mac_folder
        elif system == "Linux":
            base = Path.home() / ".config" / linux_folder
        else:
            continue

        browser_installed = base.exists()
        target_dir = base / "NativeMessagingHosts"

        # Only skip entirely-absent browsers, but always do Chrome +
        # Chromium so there's at least one guaranteed working target.
        if not browser_installed and label not in ("Google Chrome", "Chromium"):
            continue

        target_dir.mkdir(parents=True, exist_ok=True)
        manifest_path = target_dir / f"{HOST_NAME}.json"
        manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
        written.append((label, manifest_path))

    return written


def install_windows(extension_id: str, python_exe: str):
    import winreg  # noqa: available only on Windows

    wrapper = make_windows_wrapper(python_exe)
    manifest = build_manifest(str(wrapper), extension_id)
    manifest_path = HERE / f"{HOST_NAME}.json"
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")

    written = []
    for label, _mac, _linux, win_vendor_path in BROWSER_TARGETS:
        key_path = fr"Software\{win_vendor_path}\NativeMessagingHosts\{HOST_NAME}"
        try:
            key = winreg.CreateKey(winreg.HKEY_CURRENT_USER, key_path)
            winreg.SetValueEx(key, "", 0, winreg.REG_SZ, str(manifest_path))
            winreg.CloseKey(key)
            written.append((label, f"HKCU\\{key_path}"))
        except OSError as e:
            print(f"  (skipped {label}: {e})")

    return written, manifest_path


def uninstall():
    system = platform.system()
    removed = []

    if system == "Windows":
        import winreg
        for label, _mac, _linux, win_vendor_path in BROWSER_TARGETS:
            key_path = fr"Software\{win_vendor_path}\NativeMessagingHosts\{HOST_NAME}"
            try:
                winreg.DeleteKey(winreg.HKEY_CURRENT_USER, key_path)
                removed.append(f"HKCU\\{key_path}")
            except OSError:
                pass
        wrapper = HERE / "retrotube_host.bat"
        if wrapper.exists():
            wrapper.unlink()
        manifest_path = HERE / f"{HOST_NAME}.json"
        if manifest_path.exists():
            manifest_path.unlink()
    else:
        for label, mac_folder, linux_folder, _win in BROWSER_TARGETS:
            if system == "Darwin":
                base = Path.home() / "Library/Application Support" / mac_folder
            else:
                base = Path.home() / ".config" / linux_folder
            manifest_path = base / "NativeMessagingHosts" / f"{HOST_NAME}.json"
            if manifest_path.exists():
                manifest_path.unlink()
                removed.append(str(manifest_path))
        if UNIX_WRAPPER.exists():
            UNIX_WRAPPER.unlink()
            removed.append(str(UNIX_WRAPPER))

    print("Removed:")
    for r in removed:
        print(f"  - {r}")
    if not removed:
        print("  (nothing found to remove)")


def main():
    parser = argparse.ArgumentParser(description="Install the RetroTube Downloader native messaging host.")
    parser.add_argument("extension_id", nargs="?", help="Extension ID from chrome://extensions")
    parser.add_argument("--python", default=sys.executable, help="Interpreter the browser should run the bridge with (default: the interpreter running this script). "
                                              "On macOS/Linux this may also be a virtualenv directory.")
    parser.add_argument("--uninstall", action="store_true", help="Remove previously installed registrations")
    args = parser.parse_args()

    if args.uninstall:
        uninstall()
        return

    if not args.extension_id:
        parser.error("extension_id is required unless --uninstall is passed")

    try:
        args.extension_id = validate_extension_id(args.extension_id)
    except ValueError as e:
        print(f"ERROR: {e}")
        sys.exit(1)

    if not HOST_SCRIPT.exists():
        print(f"ERROR: could not find {HOST_SCRIPT}")
        sys.exit(1)

    system = platform.system()

    try:
        if system == "Windows":
            args.python = resolve_windows_interpreter(args.python)
            _validate_windows_bat_path(str(HOST_SCRIPT), "Host script")
        else:
            args.python = resolve_unix_interpreter(args.python)
    except ValueError as e:
        print(f"ERROR: {e}")
        sys.exit(1)

    info = check_interpreter(args.python)
    if info is None:
        print(f"ERROR: could not run {args.python}")
        sys.exit(1)
    py_ver, ytdlp_ver = info
    if tuple(int(x) for x in py_ver.split(".")[:2]) < MIN_PYTHON:
        print(f"WARNING: Python {py_ver} is older than the supported {MIN_PYTHON[0]}.{MIN_PYTHON[1]}+")
    if ytdlp_ver is None:
        print(f"WARNING: yt-dlp is NOT installed for {args.python}.")
        if system == "Windows":
            print(f'         Install it with: "{args.python}" -m pip install -r "{HERE / "requirements.txt"}"')
        else:
            print(f"         Install it with: {shlex.quote(args.python)} -m pip install -r {shlex.quote(str(HERE / 'requirements.txt'))}")
        print()
    else:
        print(f"Interpreter OK: Python {py_ver}, yt-dlp {ytdlp_ver}")

    print(f"Detected OS: {system}")
    print(f"Using python interpreter: {args.python}")
    print(f"Bridge script: {HOST_SCRIPT}")
    print()

    if system == "Windows":
        written, manifest_path = install_windows(args.extension_id, args.python)
        print(f"Wrote native messaging manifest: {manifest_path}")
        print("Registered registry keys for:")
        for label, key in written:
            print(f"  - {label}: {key}")
    else:
        written = install_unix(args.extension_id, args.python)
        print(f"Wrote launcher: {UNIX_WRAPPER}")
        print("Wrote native messaging manifest for:")
        for label, path in written:
            print(f"  - {label}: {path}")

    print()
    print("Done! Fully quit and reopen your browser, then click the")
    print("RetroTube Downloader icon on a video page.")


if __name__ == "__main__":
    main()
