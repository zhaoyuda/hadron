#!/usr/bin/env python3
"""Adaptive-icon foreground from the web app's icon (client/assets/icons/icon-512.png,
transparent background). The layer is 108dp (432 px at xxxhdpi); launchers mask it
to a shape inside the middle 72dp and only a 66dp circle is safe, so the mark is
scaled to 60% of the layer. Both flavors share it; the background layer is each
flavor's colour `icon_bg` (flavors/<flavor>/res/values/flavor.xml).

Run after the web icons change:  python3 shell/android/make-icon.py   (needs Pillow)
"""
from pathlib import Path
from PIL import Image

HERE = Path(__file__).resolve().parent
SRC = HERE.parent.parent / "client" / "assets" / "icons" / "icon-512.png"
OUT = HERE / "res" / "drawable-xxxhdpi" / "ic_launcher_foreground.png"
LAYER = 432

src = Image.open(SRC).convert("RGBA")
mark = src.crop(src.getbbox())                      # the ring and the three nodes
side = round(LAYER * 0.60)
mark = mark.resize((side, side), Image.LANCZOS)
img = Image.new("RGBA", (LAYER, LAYER), (0, 0, 0, 0))
img.paste(mark, ((LAYER - side) // 2, (LAYER - side) // 2), mark)
OUT.parent.mkdir(parents=True, exist_ok=True)
img.save(OUT, optimize=True)
print(f"wrote {OUT.relative_to(HERE)} ({LAYER}x{LAYER}, mark {side}px)")
