"""Draws the extension icons (a countdown ring with a play mark) at 16/32/48/128 px.
Run: python3 scripts/build-icons.py   (needs Pillow; the extension itself needs nothing)."""
import math
from pathlib import Path
from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parent.parent / "assets" / "icons"
INK, AMBER, WHITE = (27, 31, 59, 255), (242, 169, 59, 255), (255, 255, 255, 255)
S = 1024  # supersample

def draw():
    im = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    d.rounded_rectangle([0, 0, S - 1, S - 1], radius=int(S * 0.25), fill=INK)
    c, r, w = S / 2, S * 0.30, int(S * 0.085)
    ro = r + w / 2  # PIL draws arc width inward from the box edge
    box = [c - ro, c - ro, c + ro, c + ro]
    d.arc(box, start=-60, end=250, fill=AMBER, width=w)          # ring with a gap = time running out
    for ang in (-60, 250):                                         # round caps
        x, y = c + r * math.cos(math.radians(ang)), c + r * math.sin(math.radians(ang))
        d.ellipse([x - w / 2, y - w / 2, x + w / 2, y + w / 2], fill=AMBER)
    tri = [(c - S * 0.075, c - S * 0.125), (c - S * 0.075, c + S * 0.125), (c + S * 0.135, c)]
    d.polygon(tri, fill=WHITE)
    return im

if __name__ == "__main__":
    OUT.mkdir(parents=True, exist_ok=True)
    big = draw()
    for size in (16, 32, 48, 128):
        big.resize((size, size), Image.LANCZOS).save(OUT / f"icon{size}.png")
    big.resize((512, 512), Image.LANCZOS).save(OUT / "icon512-preview.png")
    print("icons written to", OUT)
