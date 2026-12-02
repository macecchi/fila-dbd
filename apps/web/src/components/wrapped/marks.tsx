// Hand-drawn marks for the Wrapped pages: every shape here is original SVG, drawn for
// this project. Nothing is traced or taken from the game's art — the pages borrow its
// mood (the claw scratch, the dial, the reaching limbs), not its assets.

/** The claw slashes' outlines, in a 120×120 box (the video export draws them on canvas). */
export const CLAW_PATHS = [
  'M38 6 C30 40 22 74 8 112 C27 80 36 44 38 6Z',
  'M68 2 C60 42 50 80 34 118 C56 84 66 44 68 2Z',
  'M100 8 C92 44 82 78 66 114 C88 82 98 46 100 8Z',
];

/** Three claw slashes, tapered at both ends. The Wrapped's own emblem. */
export function ClawMarks({ className = '' }: { className?: string }) {
  return (
    <svg className={`wr-claw ${className}`.trim()} viewBox="0 0 120 120" aria-hidden="true">
      {CLAW_PATHS.map((d) => <path key={d} d={d} />)}
    </svg>
  );
}

/** Jointed limbs reaching in from a top corner. `side` mirrors the drawing. */
export function ReachingLimbs({ side }: { side: 'left' | 'right' }) {
  return (
    <svg className={`wr-limbs wr-limbs--${side}`} viewBox="0 0 400 320" aria-hidden="true" preserveAspectRatio="xMaxYMin meet">
      <path d="M400 -6 L262 34 L128 186 L250 58 L400 30Z" />
      <path d="M400 26 L318 104 L232 276 L306 124 L400 70Z" />
      <path d="M400 96 L362 168 L338 316 L352 176 L400 132Z" />
      <path d="M344 -6 L206 12 L60 92 L204 30 L372 -6Z" />
    </svg>
  );
}

/**
 * The filter that roughens the big type (`filter: url(#wr-rough)`): the glyph edges are
 * displaced by noise, so the lettering looks worn instead of freshly rendered.
 */
export function RoughFilter() {
  return (
    <svg className="wr-defs" width="0" height="0" aria-hidden="true">
      <defs>
        <filter id="wr-rough" x="-5%" y="-10%" width="110%" height="120%">
          <feTurbulence type="fractalNoise" baseFrequency="0.04 0.35" numOctaves="2" seed="7" result="n" />
          <feDisplacementMap in="SourceGraphic" in2="n" scale="3" xChannelSelector="R" yChannelSelector="G" />
        </filter>
        {/* Small type (the stamps): the same wear, light enough to stay readable. */}
        <filter id="wr-rough-fine" x="-5%" y="-10%" width="110%" height="120%">
          <feTurbulence type="fractalNoise" baseFrequency="0.05 0.7" numOctaves="2" seed="3" result="n" />
          <feDisplacementMap in="SourceGraphic" in2="n" scale="1.6" xChannelSelector="R" yChannelSelector="G" />
        </filter>
      </defs>
    </svg>
  );
}

/**
 * Killer vs survivor split as a dial: the red arc is the killers' share, and the needle
 * sweeps once from the top and stops where the two sides meet.
 */
export function SplitDial({ killerPct, children }: { killerPct: number; children?: React.ReactNode }) {
  const r = 84;
  const c = 2 * Math.PI * r;
  const killer = (Math.min(100, Math.max(0, killerPct)) / 100) * c;
  return (
    <div className="wr-dial" style={{ '--wr-dial-turn': `${killerPct * 3.6}deg` } as React.CSSProperties}>
      <svg viewBox="0 0 200 200" aria-hidden="true">
        <g transform="rotate(-90 100 100)">
          <circle className="wr-dial-track" cx="100" cy="100" r={r} />
          <circle className="wr-dial-survivor" cx="100" cy="100" r={r} strokeDasharray={`${c - killer} ${c}`} strokeDashoffset={-killer} />
          <circle className="wr-dial-killer" cx="100" cy="100" r={r} strokeDasharray={`${killer} ${c}`} />
        </g>
        {Array.from({ length: 24 }, (_, i) => (
          <line key={i} className="wr-dial-tick" x1="100" y1="2" x2="100" y2={i % 6 === 0 ? 9 : 6} transform={`rotate(${i * 15} 100 100)`} />
        ))}
        <g className="wr-dial-needle">
          <path d="M100 0 L104 34 L100 42 L96 34Z" />
        </g>
      </svg>
      <div className="wr-dial-center">{children}</div>
    </div>
  );
}
