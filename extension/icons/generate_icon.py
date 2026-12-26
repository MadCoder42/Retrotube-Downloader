"""
generate_icon.py — builds the RetroTube Downloader Neo-Retro CRT icons.

Uses pure Python stdlib (math, struct, zlib) with 4x supersampled signed-distance
anti-aliasing so every size (16, 48, 128, 256) renders crisp and unmistakable
with zero third-party dependencies.

Run from extension/icons/ with:
    python generate_icon.py
"""
from __future__ import annotations

import math
import os
import struct
import zlib


def clamp(v: float, lo: float = 0.0, hi: float = 1.0) -> float:
    return lo if v < lo else (hi if v > hi else v)


def smoothstep(edge0: float, edge1: float, x: float) -> float:
    t = clamp((x - edge0) / (edge1 - edge0))
    return t * t * (3.0 - 2.0 * t)


def lerp(a: float, b: float, t: float) -> float:
    return a + (b - a) * t


def lerp_rgb(c1: tuple[float, float, float], c2: tuple[float, float, float], t: float) -> tuple[float, float, float]:
    t = clamp(t)
    return (lerp(c1[0], c2[0], t), lerp(c1[1], c2[1], t), lerp(c1[2], c2[2], t))


def alpha_over(
    dst: tuple[float, float, float, float],
    src: tuple[float, float, float, float],
) -> tuple[float, float, float, float]:
    sr, sg, sb, sa = src
    dr, dg, db, da = dst
    out_a = sa + da * (1.0 - sa)
    if out_a <= 1e-6:
        return (0.0, 0.0, 0.0, 0.0)
    out_r = (sr * sa + dr * da * (1.0 - sa)) / out_a
    out_g = (sg * sa + dg * da * (1.0 - sa)) / out_a
    out_b = (sb * sa + db * da * (1.0 - sa)) / out_a
    return (out_r, out_g, out_b, out_a)


def sd_rounded_box(px: float, py: float, cx: float, cy: float, hx: float, hy: float, r: float) -> float:
    qx = abs(px - cx) - (hx - r)
    qy = abs(py - cy) - (hy - r)
    out_d = math.hypot(max(qx, 0.0), max(qy, 0.0))
    in_d = min(max(qx, qy), 0.0)
    return out_d + in_d - r


def sd_triangle(
    px: float,
    py: float,
    ax: float,
    ay: float,
    bx: float,
    by: float,
    cx: float,
    cy: float,
) -> float:
    def edge(x0: float, y0: float, x1: float, y1: float) -> tuple[float, float]:
        ex, ey = x1 - x0, y1 - y0
        vx, vy = px - x0, py - y0
        t = clamp((vx * ex + vy * ey) / (ex * ex + ey * ey + 1e-12))
        dx, dy = vx - ex * t, vy - ey * t
        d2 = dx * dx + dy * dy
        cross = ex * vy - ey * vx
        return d2, cross

    d0, c0 = edge(ax, ay, bx, by)
    d1, c1 = edge(bx, by, cx, cy)
    d2, c2 = edge(cx, cy, ax, ay)
    d = math.sqrt(min(d0, d1, d2))
    # Inside if all cross products have the same sign
    inside = (c0 >= 0 and c1 >= 0 and c2 >= 0) or (c0 <= 0 and c1 <= 0 and c2 <= 0)
    return -d if inside else d


def sample_pixel(u: float, v: float, size: int) -> tuple[float, float, float, float]:
    """Evaluate icon RGBA at normalized coordinates (u, v) in [0, 1]."""
    aa = 0.75 / size
    col = (0.0, 0.0, 0.0, 0.0)

    # Palette (Neo-Retro Arcade)
    c_chassis_top = (38 / 255, 45 / 255, 88 / 255)
    c_chassis_bot = (17 / 255, 21 / 255, 43 / 255)
    c_rim_hi = (108 / 255, 130 / 255, 215 / 255)
    c_rim_outer = (9 / 255, 11 / 255, 22 / 255)
    c_screen = (8 / 255, 11 / 255, 24 / 255)
    c_cyan = (34 / 255, 230 / 255, 255 / 255)
    c_magenta = (255 / 255, 59 / 255, 127 / 255)
    c_amber = (255 / 255, 184 / 255, 48 / 255)

    # 1. Subtle CRT monitor base foot
    d_foot = sd_rounded_box(u, v, 0.50, 0.905, 0.22, 0.055, 0.025)
    a_foot = 1.0 - smoothstep(-aa, aa, d_foot)
    if a_foot > 0.0:
        foot_col = lerp_rgb((28 / 255, 34 / 255, 68 / 255), (14 / 255, 17 / 255, 36 / 255), (v - 0.85) / 0.11)
        col = alpha_over(col, (*foot_col, a_foot))

    # 2. Main CRT Monitor Chassis
    d_body = sd_rounded_box(u, v, 0.50, 0.47, 0.455, 0.425, 0.145)
    a_body = 1.0 - smoothstep(-aa, aa, d_body)
    if a_body > 0.0:
        grad_t = clamp((v - 0.05) / 0.85)
        body_rgb = lerp_rgb(c_chassis_top, c_chassis_bot, grad_t)

        # Crisp top bevel highlight inside outer edge
        edge_band = smoothstep(-0.045, -0.015, d_body) * (1.0 - smoothstep(-0.015, 0.0, d_body))
        top_bias = clamp(1.0 - (v - 0.04) / 0.55)
        body_rgb = lerp_rgb(body_rgb, c_rim_hi, edge_band * (0.28 + 0.45 * top_bias))

        # Crisp dark outer rim so icon stands out on light toolbars too
        outer_stroke = smoothstep(-0.024, -0.008, d_body)
        body_rgb = lerp_rgb(body_rgb, c_rim_outer, outer_stroke * 0.85)

        col = alpha_over(col, (*body_rgb, a_body))

    # 3. Recessed CRT Screen Viewport
    d_scr = sd_rounded_box(u, v, 0.50, 0.425, 0.365, 0.285, 0.085)
    a_scr = 1.0 - smoothstep(-aa, aa, d_scr)
    if a_scr > 0.0:
        scr_rgb = c_screen
        # Ambient radial phosphor glow behind arrow
        dist_center = math.hypot((u - 0.50) * 1.1, (v - 0.44) * 1.35)
        glow = math.exp(-dist_center * dist_center * 8.5)
        scr_rgb = lerp_rgb(scr_rgb, (22 / 255, 68 / 255, 108 / 255), glow * 0.72)

        # Subtle static CRT scanlines only on >= 48px
        if size >= 48:
            scan = 0.5 + 0.5 * math.sin(v * math.pi * 28.0)
            scr_rgb = lerp_rgb(scr_rgb, (3 / 255, 5 / 255, 12 / 255), scan * 0.14)

        # Faint top-glass sheen
        sheen = clamp(1.0 - (v - 0.14) / 0.18) * 0.09
        scr_rgb = lerp_rgb(scr_rgb, (180 / 255, 240 / 255, 255 / 255), sheen)

        # Luminous cyan inner CRT rim
        rim = smoothstep(-0.032, -0.008, d_scr)
        scr_rgb = lerp_rgb(scr_rgb, c_cyan, rim * 0.52)

        col = alpha_over(col, (*scr_rgb, a_scr))

        # 4. Download Arrow Glyph (Bold for 16px legibility)
        # Shaft + downward arrowhead
        d_shaft = sd_rounded_box(u, v, 0.50, 0.345, 0.082, 0.115, 0.025)
        d_head = sd_triangle(
            u, v,
            0.29, 0.425,
            0.71, 0.425,
            0.50, 0.625,
        )
        d_arrow = min(d_shaft, d_head)

        # Soft neon halo around arrow inside screen
        halo = math.exp(-max(d_arrow, 0.0) * 18.0) * 0.45
        if halo > 0.01:
            halo_rgb = lerp_rgb(c_cyan, c_magenta, clamp((v - 0.24) / 0.38))
            col = alpha_over(col, (*halo_rgb, halo * a_scr))

        a_arrow = (1.0 - smoothstep(-aa, aa, d_arrow)) * a_scr
        if a_arrow > 0.0:
            grad_a = clamp((v - 0.23) / 0.39)
            arrow_rgb = lerp_rgb(c_cyan, c_magenta, grad_a)
            # Crisp inner highlight along upper shaft
            hi = clamp(1.0 - (v - 0.23) / 0.20) * 0.22
            arrow_rgb = lerp_rgb(arrow_rgb, (1.0, 1.0, 1.0), hi)
            col = alpha_over(col, (*arrow_rgb, a_arrow))

        # Bottom luminous tray line under arrow tip
        d_tray = sd_rounded_box(u, v, 0.50, 0.655, 0.175, 0.024, 0.016)
        a_tray = (1.0 - smoothstep(-aa, aa, d_tray)) * a_scr
        if a_tray > 0.0:
            tray_rgb = lerp_rgb(c_amber, c_magenta, 0.25)
            col = alpha_over(col, (*tray_rgb, a_tray))

    # 5. Lower Console Chin Details (Speaker vents + Cyan Power LED)
    if size >= 32:
        # Three crisp horizontal speaker/slot ticks on left chin
        for i in range(3):
            sx = 0.22 + i * 0.075
            d_vent = sd_rounded_box(u, v, sx, 0.795, 0.024, 0.014, 0.008)
            a_vent = 1.0 - smoothstep(-aa, aa, d_vent)
            if a_vent > 0.0:
                col = alpha_over(col, (70 / 255, 84 / 255, 138 / 255, a_vent * 0.9))

    # Glowing Cyan Power LED on bottom-right chin (visible even at 16px!)
    led_cx, led_cy = 0.77, 0.795
    led_r = 0.042 if size <= 16 else 0.036
    dist_led = math.hypot(u - led_cx, v - led_cy)
    led_glow = math.exp(-max(dist_led - led_r, 0.0) * 20.0) * 0.55
    if led_glow > 0.01 and a_body > 0.0:
        col = alpha_over(col, (*c_cyan, led_glow * a_body))
    a_led = 1.0 - smoothstep(led_r - aa, led_r + aa, dist_led)
    if a_led > 0.0:
        led_rgb = lerp_rgb((1.0, 1.0, 1.0), c_cyan, clamp(dist_led / led_r))
        col = alpha_over(col, (*led_rgb, a_led))

    return col


def render_icon(size: int) -> bytes:
    """Render an RGBA PNG of size x size with 4x4 supersampling."""
    ss = 4 if size <= 64 else 2
    inv_ss2 = 1.0 / (ss * ss)
    rows = bytearray()

    for y in range(size):
        rows.append(0)  # PNG filter type 0 (None)
        for x in range(size):
            r_sum = g_sum = b_sum = a_sum = 0.0
            for sy in range(ss):
                v = (y + (sy + 0.5) / ss) / size
                for sx in range(ss):
                    u = (x + (sx + 0.5) / ss) / size
                    r, g, b, a = sample_pixel(u, v, size)
                    r_sum += r * a
                    g_sum += g * a
                    b_sum += b * a
                    a_sum += a
            a_avg = a_sum * inv_ss2
            if a_avg > 1e-6:
                r_out = int(round(clamp((r_sum * inv_ss2) / a_avg) * 255))
                g_out = int(round(clamp((g_sum * inv_ss2) / a_avg) * 255))
                b_out = int(round(clamp((b_sum * inv_ss2) / a_avg) * 255))
                a_out = int(round(clamp(a_avg) * 255))
            else:
                r_out = g_out = b_out = a_out = 0
            rows.extend((r_out, g_out, b_out, a_out))

    def png_chunk(chunk_type: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    idat = zlib.compress(bytes(rows), level=9)
    return (
        b"\x89PNG\r\n\x1a\n"
        + png_chunk(b"IHDR", ihdr)
        + png_chunk(b"IDAT", idat)
        + png_chunk(b"IEND", b"")
    )


def main() -> None:
    out_dir = os.path.dirname(os.path.abspath(__file__))
    targets = [
        (16, "icon16.png"),
        (48, "icon48.png"),
        (128, "icon128.png"),
        (256, "icon_preview.png"),
    ]
    for size, name in targets:
        path = os.path.join(out_dir, name)
        with open(path, "wb") as f:
            f.write(render_icon(size))
        print(f"wrote {name} ({size}x{size})")


if __name__ == "__main__":
    main()
