#!/usr/bin/env python3
"""Generate the motion-graphics SVGs used in README.md.

Self-contained SMIL animation only (no JS, no external fonts), so the
files animate on GitHub when referenced as images. Edit this script,
not the SVGs. Run: python3 docs/assets/build-motion.py
"""
import os

OUT = os.path.dirname(os.path.abspath(__file__))
FONT = "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif"
MONO = "ui-monospace, 'SF Mono', Menlo, Consolas, monospace"
GREEN, TEAL, INK, MUTED = "#25D366", "#2dd4bf", "#e9edef", "#8696a0"


def save(name, svg):
    with open(os.path.join(OUT, name), "w") as f:
        f.write(svg)
    print(name, len(svg), "bytes")


def wave(y, amp, color, opacity, dur, phase=0):
    """One sine-ish wave path that slides sideways forever (two copies)."""
    pts = " ".join(
        f"C {x+75} {y-amp}, {x+225} {y+amp}, {x+300} {y}" for x in range(0, 2400, 300)
    )
    return f"""
  <g opacity="{opacity}">
    <path d="M0 {y} {pts} L2400 400 L0 400 Z" fill="{color}"/>
    <animateTransform attributeName="transform" type="translate"
      values="0 0;-1200 0" dur="{dur}s" begin="-{phase}s" repeatCount="indefinite"/>
  </g>"""


def bubble(x, y, w, text, dur, delay, fill="#202c33", color=INK, size=15):
    return f"""
  <g>
    <animateTransform attributeName="transform" type="translate"
      values="0 0;0 -10;0 0" dur="{dur}s" begin="-{delay}s" repeatCount="indefinite"/>
    <rect x="{x}" y="{y}" width="{w}" height="38" rx="12" fill="{fill}" fill-opacity="0.92"/>
    <text x="{x+w/2}" y="{y+24}" font-size="{size}" fill="{color}" text-anchor="middle">{text}</text>
  </g>"""


def banner():
    dots = "".join(
        f'<circle cx="{545+i*22}" cy="298" r="6" fill="{GREEN}">'
        f'<animate attributeName="opacity" values="0.25;1;0.25" dur="1.2s" '
        f'begin="{i*0.2}s" repeatCount="indefinite"/></circle>'
        for i in range(3)
    )
    stars = "".join(
        f'<g transform="translate({x} {y})"><path d="M0 -14 L4 -4 L14 -4 L6 3 L9 13 L0 7 L-9 13 L-6 3 L-14 -4 L-4 -4 Z" fill="{c}" opacity="0.85">'
        f'<animateTransform attributeName="transform" type="rotate" values="0;25;0" dur="{d}s" repeatCount="indefinite"/></path></g>'
        for x, y, c, d in [(150, 70, TEAL, 6), (1050, 60, GREEN, 7), (980, 250, "#f0b429", 5), (210, 255, GREEN, 8)]
    )
    return f"""<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="360" viewBox="0 0 1200 360" font-family="{FONT}" role="img" aria-label="WA-BOT, Sassy Bot - one WhatsApp bot that runs a whole group">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#0b141a">
        <animate attributeName="stop-color" values="#0b141a;#0a1f1a;#0b141a" dur="9s" repeatCount="indefinite"/>
      </stop>
      <stop offset="1" stop-color="#0d2b21">
        <animate attributeName="stop-color" values="#0d2b21;#0b141a;#0d2b21" dur="9s" repeatCount="indefinite"/>
      </stop>
    </linearGradient>
    <linearGradient id="title" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="{GREEN}"/><stop offset="0.5" stop-color="{TEAL}"/><stop offset="1" stop-color="{GREEN}"/>
      <animate attributeName="x1" values="-1;0" dur="4s" repeatCount="indefinite"/>
      <animate attributeName="x2" values="0;1" dur="4s" repeatCount="indefinite"/>
    </linearGradient>
    <clipPath id="round"><rect width="1200" height="360" rx="24"/></clipPath>
  </defs>
  <g clip-path="url(#round)">
    <rect width="1200" height="360" fill="url(#bg)"/>
    {wave(300, 26, GREEN, 0.16, 14)}
    {wave(322, 20, TEAL, 0.20, 9, 3)}
    {stars}
    {bubble(70, 130, 170, "/skillson 🤖", 5, 0)}
    {bubble(90, 190, 150, "/sticker ✨", 6, 2)}
    {bubble(950, 120, 180, "/exporton 📦", 5.5, 1)}
    {bubble(975, 185, 155, "/epicfree 🎮", 6.5, 3)}
    <text x="600" y="150" font-size="96" font-weight="800" letter-spacing="2" fill="url(#title)" text-anchor="middle">WA-BOT</text>
    <text x="600" y="198" font-size="30" font-weight="600" fill="{INK}" text-anchor="middle">Sassy Bot 🍁</text>
    <text x="600" y="240" font-size="21" fill="{MUTED}" text-anchor="middle">One WhatsApp bot that runs a whole group</text>
    {dots}
  </g>
</svg>
"""


def typing():
    phrases = [
        "/skillson — top agent skills, Mon / Wed / Fri",
        "/exporton — daily export products, real data",
        "/sticker — stickers with sound that plays on tap",
        "/epicon — Epic free games, posted for you",
        "/roast — resume loop till it scores 85+",
        "/tgmovie — direct links, every file of your quality",
    ]
    n, slot = len(phrases), 3.2
    total = n * slot
    rows = ""
    for i, p in enumerate(phrases):
        a, b = i / n, (i + 1) / n
        rows += f"""
  <g opacity="0">
    <animate attributeName="opacity" values="0;0;1;1;0;0"
      keyTimes="0;{a:.3f};{a+0.02:.3f};{b-0.02:.3f};{b:.3f};1" dur="{total}s" repeatCount="indefinite"/>
    <animateTransform attributeName="transform" type="translate"
      values="0 14;0 14;0 0;0 0;0 -14;0 -14"
      keyTimes="0;{a:.3f};{a+0.02:.3f};{b-0.02:.3f};{b:.3f};1" dur="{total}s" repeatCount="indefinite"/>
    <text x="450" y="42" font-size="21" fill="{INK}" text-anchor="middle">{p}</text>
  </g>"""
    return f"""<svg xmlns="http://www.w3.org/2000/svg" width="900" height="64" viewBox="0 0 900 64" font-family="{MONO}" role="img" aria-label="Rotating WA-BOT commands">
  <rect width="900" height="64" rx="16" fill="#0b141a"/>
  <circle cx="34" cy="32" r="7" fill="{GREEN}">
    <animate attributeName="opacity" values="1;0.3;1" dur="1.6s" repeatCount="indefinite"/>
  </circle>
  {rows}
  <rect x="862" y="20" width="10" height="24" fill="{TEAL}">
    <animate attributeName="opacity" values="1;1;0;0" keyTimes="0;0.5;0.5;1" dur="1s" repeatCount="indefinite"/>
  </rect>
</svg>
"""


# Simple stroke icons, drawn in a 48x48 box centred on 0,0.
ICONS = {
    "Stickers": '<rect x="-16" y="-16" width="32" height="32" rx="8"/><path d="M16 4 L4 16 L16 16 Z" fill="currentColor" stroke="none"/>',
    "Agent skills": '<rect x="-15" y="-10" width="30" height="24" rx="7"/><circle cx="-6" cy="2" r="2.6" fill="currentColor" stroke="none"/><circle cx="6" cy="2" r="2.6" fill="currentColor" stroke="none"/><path d="M0 -10 V-18"/><circle cx="0" cy="-20" r="3"/>',
    "Export": '<circle r="17"/><ellipse rx="8" ry="17"/><path d="M-17 0 H17 M-14 -9 H14 M-14 9 H14"/>',
    "Epic games": '<rect x="-19" y="-11" width="38" height="22" rx="11"/><path d="M-11 -4 V4 M-15 0 H-7"/><circle cx="9" cy="-3" r="2.2" fill="currentColor" stroke="none"/><circle cx="14" cy="3" r="2.2" fill="currentColor" stroke="none"/>',
    "Resume roast": '<path d="M0 -19 C7 -8 13 -3 13 6 a13 13 0 1 1 -26 0 C-13 -3 -7 -8 0 -19 Z"/><path d="M0 -4 C4 1 6 4 6 8 a6 6 0 1 1 -12 0 C-6 4 -4 1 0 -4 Z"/>',
    "Movies": '<rect x="-18" y="-13" width="36" height="26" rx="5"/><path d="M-4 -7 L9 0 L-4 7 Z" fill="currentColor" stroke="none"/>',
    "Moderation": '<path d="M0 -19 L15 -13 V2 C15 11 8 16 0 19 C-8 16 -15 11 -15 2 V-13 Z"/><path d="M-6 0 L-1 5 L7 -5"/>',
}
COLORS = [GREEN, TEAL, "#f0b429", "#fb923c", "#fb7185", "#38bdf8", "#34d399"]


def features():
    cards = ""
    for i, ((label, icon), color) in enumerate(zip(ICONS.items(), COLORS)):
        x = 86 + i * 171
        cards += f"""
  <g transform="translate({x} 0)">
    <rect x="-76" y="18" width="152" height="150" rx="18" fill="#122019" stroke="{color}" stroke-opacity="0.35"/>
    <g transform="translate(0 78)" color="{color}" fill="none" stroke="{color}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
      <animateTransform attributeName="transform" type="translate" additive="sum"
        values="0 0;0 -7;0 0" dur="3.2s" begin="-{i*0.45:.2f}s" repeatCount="indefinite"/>
      {icon}
    </g>
    <text y="140" font-size="17" font-weight="600" fill="{INK}" text-anchor="middle">{label}</text>
    <circle cx="0" cy="154" r="3.5" fill="{color}">
      <animate attributeName="opacity" values="0.25;1;0.25" dur="2.4s" begin="-{i*0.35:.2f}s" repeatCount="indefinite"/>
    </circle>
  </g>"""
    return f"""<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="186" viewBox="0 0 1200 186" font-family="{FONT}" role="img" aria-label="WA-BOT features: stickers, agent skills, export, Epic games, resume roast, movies, moderation">
  <rect width="1200" height="186" rx="24" fill="#0b141a"/>
  {cards}
</svg>
"""


def divider():
    return f"""<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="28" viewBox="0 0 1200 28" role="img" aria-label="">
  <defs>
    <linearGradient id="line" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="{GREEN}" stop-opacity="0"/>
      <stop offset="0.5" stop-color="{TEAL}"/>
      <stop offset="1" stop-color="{GREEN}" stop-opacity="0"/>
      <animate attributeName="x1" values="-1;0" dur="3.5s" repeatCount="indefinite"/>
      <animate attributeName="x2" values="0;1" dur="3.5s" repeatCount="indefinite"/>
    </linearGradient>
  </defs>
  <rect x="60" y="12" width="1080" height="3" rx="1.5" fill="url(#line)"/>
  <circle cx="600" cy="13.5" r="5" fill="{GREEN}">
    <animate attributeName="r" values="4;6.5;4" dur="2s" repeatCount="indefinite"/>
    <animate attributeName="opacity" values="0.6;1;0.6" dur="2s" repeatCount="indefinite"/>
  </circle>
</svg>
"""


def footer():
    return f"""<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="170" viewBox="0 0 1200 170" font-family="{FONT}" role="img" aria-label="WA-BOT - made by Jaikishan, built on Baileys">
  <defs><clipPath id="round"><rect width="1200" height="170" rx="24"/></clipPath></defs>
  <g clip-path="url(#round)">
    <rect width="1200" height="170" fill="#0b141a"/>
    {wave(120, 18, GREEN, 0.22, 11)}
    {wave(138, 14, TEAL, 0.28, 8, 2)}
    <text x="600" y="62" font-size="26" font-weight="700" fill="{INK}" text-anchor="middle">WA-BOT · Sassy Bot 🍁</text>
    <text x="600" y="96" font-size="17" fill="{MUTED}" text-anchor="middle">Made by Jaikishan · Built on Baileys · Runs a whole group</text>
  </g>
</svg>
"""


if __name__ == "__main__":
    save("banner.svg", banner())
    save("typing.svg", typing())
    save("features.svg", features())
    save("divider.svg", divider())
    save("footer.svg", footer())
