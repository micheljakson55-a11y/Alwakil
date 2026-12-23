#!/usr/bin/env python3
"""Generate ALWAKIL PWA icons: و monogram on deep-green rounded square.

Reproducible: python3 generate-icons.py  (requires Pillow)
Outputs icons/*.png + og-image.png. No external assets.
"""
import os
from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.dirname(os.path.abspath(__file__))
ICONS = os.path.join(ROOT, "icons")
os.makedirs(ICONS, exist_ok=True)

FONT_CANDIDATES = [
    "/usr/share/fonts/truetype/noto/NotoKufiArabic-ExtraBold.ttf",
    "/usr/share/fonts/truetype/noto/NotoSansArabic-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
]
LATIN_CANDIDATES = [
    "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
]


def font(candidates, size):
    for path in candidates:
        if os.path.exists(path):
            return ImageFont.truetype(path, size)
    return ImageFont.load_default()


def lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))


def make_icon(size, maskable=False):
    """Gradient deep-green -> teal, gold ring accent, cream و centred."""
    ss = 4  # supersample for smooth edges
    s = size * ss
    img = Image.new("RGB", (s, s))
    px = img.load()
    top, bottom = (10, 42, 34), (14, 124, 99)  # #0a2a22 -> #0e7c63
    for y in range(s):
        c = lerp(top, bottom, y / max(s - 1, 1))
        for x in range(0, s, ss):  # fill in blocks for speed, smooth enough
            for dx in range(ss):
                if x + dx < s:
                    px[x + dx, y] = c
    draw = ImageDraw.Draw(img, "RGBA")
    pad = int(s * (0.20 if maskable else 0.07))
    # soft inner glow circle behind monogram
    r = int(s * 0.34)
    cx = cy = s // 2
    draw.ellipse([cx - r, cy - r, cx + r, cy + r], fill=(47, 191, 155, 46))
    # gold ring
    ring_r = int(s * (0.30 if maskable else 0.36))
    draw.ellipse([cx - ring_r, cy - ring_r, cx + ring_r, cy + ring_r],
                 outline=(201, 164, 92, 255), width=max(2, int(s * 0.016)))
    # monogram
    f = font(FONT_CANDIDATES, int(s * (0.42 if maskable else 0.50)))
    draw.text((cx, cy), "و", font=f, fill=(247, 243, 232, 255), anchor="mm")
    img = img.resize((size, size), Image.LANCZOS)
    if not maskable:
        # rounded corners with transparency
        mask = Image.new("L", (size * ss, size * ss), 0)
        ImageDraw.Draw(mask).rounded_rectangle(
            [0, 0, size * ss - 1, size * ss - 1],
            radius=int(size * ss * 0.22), fill=255)
        mask = mask.resize((size, size), Image.LANCZOS)
        out = Image.new("RGBA", (size, size), (0, 0, 0, 0))
        out.paste(img, (0, 0), mask)
        return out
    return img.convert("RGBA")


def make_og():
    w, h = 1200, 630
    img = Image.new("RGB", (w, h))
    px = img.load()
    top, bottom = (10, 42, 34), (14, 90, 72)
    for y in range(h):
        c = lerp(top, bottom, y / (h - 1))
        for x in range(w):
            px[x, y] = c
    draw = ImageDraw.Draw(img, "RGBA")
    icon = make_icon(300)
    img.paste(icon, (90, (h - 300) // 2), icon)
    draw.text((w - 90, 215), "الوكيل", font=font(FONT_CANDIDATES, 120),
              fill=(247, 243, 232), anchor="rm")
    draw.text((w - 90, 330), "مساعدك الذكي بالعربية أولاً",
              font=font(FONT_CANDIDATES, 46), fill=(190, 220, 208), anchor="rm")
    draw.text((w - 90, 420), "ALWAKIL — Arabic-first AI assistant",
              font=font(LATIN_CANDIDATES, 34), fill=(201, 164, 92), anchor="rm")
    return img


if __name__ == "__main__":
    for name, size, maskable in [
        ("icon-192.png", 192, False),
        ("icon-512.png", 512, False),
        ("icon-maskable-512.png", 512, True),
        ("apple-touch-icon.png", 180, True),
        ("favicon-32.png", 32, False),
        ("favicon-16.png", 16, False),
    ]:
        make_icon(size, maskable).save(os.path.join(ICONS, name), optimize=True)
        print("icons/" + name)
    make_og().save(os.path.join(ROOT, "og-image.png"), optimize=True)
    print("og-image.png")
