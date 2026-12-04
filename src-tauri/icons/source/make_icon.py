"""Generates icon.svg: full moon + momiji (maple) leaf on indigo, with seigaiha waves.

Hazuki (葉月) = "leaf month", the traditional name for August: leaf + moon.
Run: python make_icon.py  →  then `npx tauri icon src-tauri/icons/source/icon.svg`
"""
import math

S = 1024


def maple_leaf(cx, cy, scale, rotation_deg):
    """7-lobed Japanese maple outline with serrated lobes and a short stem."""
    lobes = [(-118, 0.55), (-78, 0.82), (-38, 0.96), (0, 1.0), (38, 0.96), (78, 0.82), (118, 0.55)]
    valley_r = 0.34
    pts = []

    def polar(angle_deg, r):
        a = math.radians(angle_deg - 90 + rotation_deg)  # 0° = up
        return (cx + math.cos(a) * r * scale, cy + math.sin(a) * r * scale)

    # Stem notch at the bottom, between the two lowest lobes.
    pts.append(polar(160, valley_r * 0.9))
    for i, (ang, ln) in enumerate(lobes):
        left_valley = (lobes[i - 1][0] + ang) / 2 if i else ang - 22
        right_valley = (lobes[i + 1][0] + ang) / 2 if i < len(lobes) - 1 else ang + 22
        pts.append(polar(left_valley, valley_r))
        # Serrations along the left edge, the tip, then the right edge.
        pts.append(polar(ang - 13, ln * 0.58))
        pts.append(polar(ang - 9, ln * 0.66))
        pts.append(polar(ang - 7, ln * 0.82))
        pts.append(polar(ang - 4, ln * 0.86))
        pts.append(polar(ang, ln))
        pts.append(polar(ang + 4, ln * 0.86))
        pts.append(polar(ang + 7, ln * 0.82))
        pts.append(polar(ang + 9, ln * 0.66))
        pts.append(polar(ang + 13, ln * 0.58))
    pts.append(polar(right_valley, valley_r))
    pts.append(polar(-160, valley_r * 0.9))
    outline = "M" + " L".join(f"{x:.1f},{y:.1f}" for x, y in pts) + " Z"

    # Stem: a gently tapering stroke out of the bottom notch.
    stem_start = polar(180, valley_r * 0.5)
    stem_end = polar(185, 0.62)
    veins = [(polar(0, 0.05), polar(ang, ln * 0.86)) for ang, ln in lobes]
    return outline, stem_start, stem_end, veins


def seigaiha(y0, rows, radius):
    """Rows of overlapping concentric half-circles (traditional wave pattern)."""
    arcs = []
    for row in range(rows):
        y = y0 + row * radius * 0.5
        offset = (row % 2) * radius
        x = -radius + offset
        while x < S + radius:
            for k, f in enumerate((1.0, 0.72, 0.44)):
                r = radius * f
                arcs.append(
                    f'<path d="M{x - r:.1f},{y:.1f} A{r:.1f},{r:.1f} 0 0 1 {x + r:.1f},{y:.1f}" />'
                )
            x += radius * 2
    return "\n      ".join(arcs)


leaf, stem_a, stem_b, veins = maple_leaf(cx=400, cy=630, scale=300, rotation_deg=-22)
vein_paths = "\n      ".join(f'<path d="M{a[0]:.1f},{a[1]:.1f} L{b[0]:.1f},{b[1]:.1f}" />' for a, b in veins)

svg = f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {S} {S}" width="{S}" height="{S}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#2b2560"/>
      <stop offset="1" stop-color="#12102a"/>
    </linearGradient>
    <radialGradient id="moon" cx="0.42" cy="0.38" r="0.7">
      <stop offset="0" stop-color="#fff8e4"/>
      <stop offset="0.65" stop-color="#f3dfaa"/>
      <stop offset="1" stop-color="#d9b56e"/>
    </radialGradient>
    <radialGradient id="glow" cx="0.5" cy="0.5" r="0.5">
      <stop offset="0.55" stop-color="#f6e2a8" stop-opacity="0.35"/>
      <stop offset="1" stop-color="#f6e2a8" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="leaf" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#f2603c"/>
      <stop offset="1" stop-color="#b8231a"/>
    </linearGradient>
    <clipPath id="tile"><rect width="{S}" height="{S}" rx="228"/></clipPath>
    <filter id="shadow" x="-20%" y="-20%" width="140%" height="140%">
      <feGaussianBlur in="SourceAlpha" stdDeviation="14"/>
      <feOffset dx="10" dy="16"/>
      <feComponentTransfer><feFuncA type="linear" slope="0.45"/></feComponentTransfer>
      <feMerge><feMergeNode/><feMergeNode in="SourceGraphic"/></feMerge>
    </filter>
  </defs>

  <g clip-path="url(#tile)">
    <rect width="{S}" height="{S}" fill="url(#bg)"/>

    <!-- seigaiha waves -->
    <g fill="none" stroke="#3a3480" stroke-width="7" opacity="0.55">
      {seigaiha(y0=830, rows=5, radius=96)}
    </g>

    <!-- moon with soft glow -->
    <circle cx="610" cy="410" r="370" fill="url(#glow)"/>
    <circle cx="610" cy="410" r="262" fill="url(#moon)"/>
    <circle cx="690" cy="330" r="34" fill="#e6c98a" opacity="0.35"/>
    <circle cx="540" cy="470" r="22" fill="#e6c98a" opacity="0.3"/>
    <circle cx="700" cy="500" r="16" fill="#e6c98a" opacity="0.3"/>

    <!-- momiji leaf -->
    <g filter="url(#shadow)">
      <path d="M{stem_a[0]:.1f},{stem_a[1]:.1f} L{stem_b[0]:.1f},{stem_b[1]:.1f}"
            stroke="#a5221a" stroke-width="22" stroke-linecap="round" fill="none"/>
      <path d="{leaf}" fill="url(#leaf)" stroke="#9c1f17" stroke-width="6" stroke-linejoin="round"/>
    </g>
    <g stroke="#9c1f17" stroke-width="7" stroke-linecap="round" opacity="0.75">
      {vein_paths}
    </g>
  </g>
</svg>
'''
open("icon.svg", "w", encoding="utf-8").write(svg)
print("wrote icon.svg")
