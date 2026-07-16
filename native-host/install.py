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
    python install.py --uninstall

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
import stat
import sys
from pathlib import Path

HOST_NAME = "com.retrotube.downloader"
HERE = Path(__file__).resolve().parent
HOST_SCRIPT = HERE / "retrotube_host.py"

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


def build_manifest(path_to_executable: str, extension_id: str) -> dict:
    return {
        "name": HOST_NAME,
        "description": "RetroTube Downloader bridge to yt-dlp/ffmpeg",
        "path": path_to_executable,
        "type": "stdio",
        "allowed_origins": [f"chrome-extension://{extension_id}/"],
    }


def make_windows_wrapper(python_exe: str) -> Path:
    """Chrome on Windows needs an .exe/.bat, not a bare .py file."""
    wrapper = HERE / "retrotube_host.bat"
    wrapper.write_text(
        "@echo off\r\n"
        f'"{python_exe}" "{HOST_SCRIPT}" %*\r\n',
        encoding="utf-8",
    )
    return wrapper


def install_unix(extension_id: str, python_exe: str):
    # Make the script directly executable via its shebang line.
    st = os.stat(HOST_SCRIPT)
    os.chmod(HOST_SCRIPT, st.st_mode | stat.S_IEXEC | stat.S_IXGRP | stat.S_IXOTH)

    manifest = build_manifest(str(HOST_SCRIPT), extension_id)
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

    print("Removed:")
    for r in removed:
        print(f"  - {r}")
    if not removed:
        print("  (nothing found to remove)")


def main():
    parser = argparse.ArgumentParser(description="Install the RetroTube Downloader native messaging host.")
    parser.add_argument("extension_id", nargs="?", help="Extension ID from chrome://extensions")
    parser.add_argument("--python", default=sys.executable, help="Path to the python3 interpreter to use (default: current interpreter)")
    parser.add_argument("--uninstall", action="store_true", help="Remove previously installed registrations")
    args = parser.parse_args()

    if args.uninstall:
        uninstall()
        return

    if not args.extension_id:
        parser.error("extension_id is required unless --uninstall is passed")

    if not HOST_SCRIPT.exists():
        print(f"ERROR: could not find {HOST_SCRIPT}")
        sys.exit(1)

    system = platform.system()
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
        print("Wrote native messaging manifest for:")
        for label, path in written:
            print(f"  - {label}: {path}")

    print()
    print("Done! Fully quit and reopen your browser, then click the")
    print("RetroTube Downloader icon on a video page.")


if __name__ == "__main__":
    main()
