# Gravity Flip

A mobile-first endless runner built with plain HTML, CSS, and JavaScript on a `<canvas>` in a vertical **9:16** neon space theme. Zero external images, fonts, or libraries.

## Gameplay
- Your runner moves forward automatically between the ceiling and floor rails.
- **Tap the screen** or press **Space** (also `ArrowUp` / `ArrowDown`) to flip gravity.
- Obstacles spawn on both floor and ceiling with guaranteed-solvable spacing at every speed.
- Collect gold energy orbs for **+10** bonus points each.
- Speed ramps up slowly every **15 seconds** (up to `2.0×`).
- Beat and persist your **Best Score** locally with `localStorage`.

## Features
- Vertical 9:16 responsive neon space layout with parallax stars, ringed planet, and moving rail grid
- Smooth flip interpolation, squash-and-stretch, ribbon trail, particles, shockwaves, and screen shake on crash
- Synthesized Web Audio sound effects with a persistent mute toggle (button or `M` key)
- Start screen, in-game HUD (`SCORE`, `BEST`, `SPD`), and Game Over screen with quick restart

## Run Locally
Open [index.html](index.html) directly in a browser, or serve the folder locally:

```bash
npx serve .
```

Then visit the local URL printed in your terminal.
