"""
generate_icon.py — builds the RetroTube Downloader extension icon.

Draws a small pixel-art grid by hand (a CRT/cartridge shape with a
download glyph on the screen) using a limited retro palette, then
scales it up with nearest-neighbour resampling so every edge stays
crisp and blocky at each required Chrome icon size (16/48/128).

Run once with: python3 generate_icon.py
"""
from PIL import Image

# ---- palette (matches the extension's "Arcade Cabinet" dark theme) ----
T = (0, 0, 0, 0)          # transparent
SHELL = (26, 15, 46, 255)      # deep indigo cartridge shell
SHELL_HI = (45, 27, 74, 255)   # shell highlight edge
SCREEN_BG = (16, 9, 31, 255)   # near-black CRT screen
CYAN = (41, 241, 255, 255)     # electric cyan
MAGENTA = (255, 46, 136, 255)  # hot magenta
AMBER = (255, 204, 0, 255)     # coin gold

# 24x24 pixel grid, values index into palette above
G, S, H, B, C, M, A = 'G', 'S', 'H', 'B', 'C', 'M', 'A'
PALETTE = {
    'G': T, 'S': SHELL, 'H': SHELL_HI, 'B': SCREEN_BG,
    'C': CYAN, 'M': MAGENTA, 'A': AMBER,
}

rows = [
    "........HHHHHHHHHH......",
    ".......HSSSSSSSSSSH.....",
    "......HSSSSSSSSSSSSH....",
    ".....HSSHHHHHHHHHHSSH...",
    "....HSSHBBBBBBBBBBHSSH..",
    "...HSSHBBBBBBBBBBBBHSSH.",
    "...HSHBBBBBBBBBBBBBBHSH.",
    "..HSHBBBBBBCCCCBBBBBBHS.",
    "..HSHBBBBBBCCCCBBBBBBHS.",
    "..HSHBBBBBCCCCCCBBBBBHS.",
    "..HSHBBBBBCCCCCCBBBBBHS.",
    "..HSHBBBBMCCCCCCMBBBBHS.",
    "..HSHBBBBMMCCCCMMBBBBHS.",
    "..HSHBBBBBMMCCMMBBBBBHS.",
    "..HSHBBBBBBMMMMBBBBBBHS.",
    "..HSHBBBBBBBMMBBBBBBBHS.",
    "..HSHBBBBAAAAAAAABBBBHS.",
    "..HSHHBBBBBBBBBBBBBHHS..",
    "...HSSHHHHHHHHHHHHSSH...",
    "...HSSSAA......AASSSH...",
    "....HSSSA........ASSH...",
    ".....HSSS........SSH....",
    "......HSSSSSSSSSSSSH....",
    ".......HHHHHHHHHHHH.....",
]

def build_base_image():
    size = len(rows)
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    px = img.load()
    for y, row in enumerate(rows):
        for x, ch in enumerate(row):
            px[x, y] = PALETTE.get(ch, T)
    return img

def main():
    base = build_base_image()
    for size in (16, 48, 128):
        out = base.resize((size, size), Image.NEAREST)
        out.save(f"icon{size}.png")
        print(f"wrote icon{size}.png")
    # also keep a large preview for the README / store listing
    base.resize((256, 256), Image.NEAREST).save("icon_preview.png")
    print("wrote icon_preview.png")

if __name__ == "__main__":
    main()
