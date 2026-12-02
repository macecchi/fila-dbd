# Design

Read this before any UI work. It records what the product should look like and, just as
much, what it must not look like. The rules come from review of real work on this repo; each
one says where it came from, so a later change can judge whether the reason still holds.

## What we are after

Fila DBD is a tool for Dead by Daylight streamers. It should look like it belongs next to
the game: dark, quiet, a little grim. It should never look like a generic SaaS product or
like something an AI produced on autopilot. When a design choice could sit unchanged on any
startup's landing page, it is the wrong choice here.

Two surfaces, two registers:

- **The app** (landing, channel page, queue, settings) is a tool the streamer glances at
  mid-match, next to the game and OBS. It is plain on purpose: DM Sans, JetBrains Mono for
  data, the tokens in `styles/base.css`, small radii, no decoration that costs a paint.
  The performance rules in `CLAUDE.md` ("Compositing") are design rules here.
- **The Wrapped** (Retrospectiva: `/:channel/wrapped`, its video export, its banner) is a
  show. It has its own look, below, and none of it leaks into the app.

## Never (both surfaces)

These read as generic or machine-made. Each was built once and rejected.

- **Nothing tilted.** No rubber stamps, no rotated notes, cards, badges or labels, no
  "hand-placed" paper scraps. Everything sits square to the page. (The first Wrapped
  redesign had a slanted red "record day" stamp and torn paper notes at ±1.5°; the review
  called it generic AI slop. They became flat ledger rows.)
- **No purple-to-anything gradients, no gradient-clipped text, no glassmorphism, no pill
  buttons, no soft rounded cards with drop shadows** on the Wrapped. That was the look the
  redesign replaced.
- **No emoji as decoration** in generated or interface text on the Wrapped (the narrative
  prompt forbids them too).
- **No game assets except character portraits and the app's emblem.** No icons, perk or UI
  art. The emblem is the header logo (`Dead-by-Daylight-Emblem.webp`), tinted; every other
  mark is drawn for this project (`components/wrapped/marks.tsx`). (The Wrapped first had
  its own three claw slashes; Mario replaced them with the coloured app logo on 2026-12-02,
  as it reads as the app's own mark.)
- **No money on the Wrapped.** No donation totals, no top donors, no amounts. Streamers
  track that in their donation platform; a second number that can disagree only confuses,
  and they would not share it anyway.
- **No distressed type, no second serif.** The big type was once roughened by an SVG
  displacement filter (`#wr-rough`) and the AI lines set in a journal serif; both were
  dropped as costume. Oswald stays clean, and the lore lines use the app's own sans.
- **No fake texture props.** Paper, tape, pins, coffee rings, polaroid frames: decoration
  pretending to be an object. Texture here is grain and light, applied to the page itself.

When unsure, the test is: would this element still be there if it had to be explained to
the streamer in one sentence? A stamp says nothing a plain row does not.

## The Wrapped look

The trial, not a dashboard. Source of truth: the header of `styles/wrapped.css`.

- **Page**: near-black (`--w-void`), fine grain, lit from below in blood red. One accent
  colour, `--w-blood`. `--w-steel` exists only to tell survivors from killers.
- **Type**, three voices:
  - *Carved*: Oswald 600 to 700, uppercase, clean edges.
    Titles and big numbers only. Never on small text: it turns to mush.
  - *Label*: Oswald 500, small, tracked out. Eyebrows, units, buttons.
  - *Lore*: the app's sans (DM Sans) in italic, for the lines the AI wrote, with a thin rule
    on the left.
- **Structure is hairlines and rows**, like a ledger: 1px `--w-faint` rules, values right
  aligned, a thin bar under a row when a quantity needs comparing. Frames are hard-cut
  (`--w-cut` clip-path), never rounded.
- **Emphasis by colour and size, not by ornament**: the top row is larger or red. That is
  the whole vocabulary.
- **Marks**: the app's emblem in `--w-blood` (`AppEmblem`: a CSS mask over the logo, its
  box hugging the drawing), the reaching limbs in the top corners, the killer/survivor dial.
  Used sparingly: one mark per slide at most.
- **Sizing**: slides are in `em` from `.wrapped-stage`'s `font-size` clamp, so one value
  scales a slide from a phone to a desktop. New slide CSS is in `em`, not `rem`.
- **A slide must fit the window without scrolling, at any size; nothing under the hint.**
  The stage keeps a top band (close, progress, share) and a bottom band (the tap hint) as
  padding, and `useFitStage` lowers the stage `font-size` until the slide fits between them.
  Decorative layers (`.wr-intro-banner`, `.wr-vod-backdrop`) bleed sideways only: one that
  reaches past the stage vertically makes it scroll even when the text fits.
- **Motion**: looping animations are transform/opacity only (fog pan, spinner). Everything
  else plays once when the slide enters: rows rise in, bars grow from the left, digits pop.
- **The video export** draws the same design on a canvas (`PALETTE`, `drawCarved`,
  `drawEmblem` in `WrappedExportPage.tsx`). Change both together.

## Adding a slide or a screen

1. Start from an existing pattern: a headline block (eyebrow, carved word, red figure), a
   ledger list (`.wr-ranks`, `.wr-sources-list`, `.wr-record`), a lore caption.
2. Show only what the data really has. A slide whose data is thin or absent is skipped,
   not padded (the sources slide appears only when two or more sources have requests).
3. Screenshot it at 390×844 and at desktop, check a short window (1280×720, 360×640) has no
   stage scroll, before calling it done, and look for anything
   on the Never list.
