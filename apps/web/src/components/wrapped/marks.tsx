// Marks for the Wrapped pages: the app's emblem, and original SVG drawn for this project.

/** The app's emblem (the header logo), tinted by the element's `color` through a CSS mask. */
export function AppEmblem({ className = '' }: { className?: string }) {
  return <span className={`wr-logo ${className}`.trim()} aria-hidden="true" />;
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
