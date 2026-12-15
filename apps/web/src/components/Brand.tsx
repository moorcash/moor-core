import { useEffect, useId, useState, type ReactNode } from 'react';

/** The wordmark is the address; the mark eats it and spits it back (once in the header, in a loop on loading screens). */
const WORD = [...'moor.cash'];
const FRAME =
  'M 0 22.5 L 0 351.457031 C 0 363.882812 10.074219 373.957031 22.5 373.957031 L 351.457031 373.957031 C 363.882812 373.957031 373.957031 363.882812 373.957031 351.457031 L 373.957031 22.5 C 373.957031 10.074219 363.882812 0 351.457031 0 L 22.5 0 C 10.074219 0 0 10.074219 0 22.5 Z';
// The mark is two pieces split by a diagonal gap; drawn as separate jaws they can open and close like a mouth.
const UPPER =
  'M 511.992188 0 L 511.992188 51.605469 C 511.992188 58.058594 508.875 64.183594 503.605469 67.949219 L 324.382812 196.210938 L 223.535156 64.292969 L 0.550781 397.796875 L 0.550781 0 Z';
const LOWER =
  'M 282.558594 310.929688 L 231.058594 232.660156 L 153.328125 397.796875 L 127.09375 453.597656 L 189.558594 397.796875 L 376.847656 397.796875 L 384.480469 253.085938 Z';

/** The MOOR mark with movable jaws; `chomping` keeps it biting in a loop, for loading screens. */
export function MoorMark({ size = 30, chomping = false }: { size?: number; chomping?: boolean }) {
  const clip = useId();
  return (
    <svg
      className={`brand__mark${chomping ? ' is-chomping' : ''}`}
      viewBox="0 0 375 375"
      width={size}
      height={size}
      aria-hidden="true"
    >
      <defs>
        <clipPath id={clip}>
          <path d={FRAME} />
        </clipPath>
      </defs>
      <g className="jaw jaw--upper">
        <path clipPath={`url(#${clip})`} d={UPPER} />
      </g>
      <g className="jaw jaw--lower">
        <path clipPath={`url(#${clip})`} d={LOWER} />
      </g>
    </svg>
  );
}

/**
 * The mark chomps the wordmark letter by letter, then opens wide and spits it back out. Plays once on load and
 * again on hover; the key restarts the CSS animation.
 */
export function Brand() {
  const [run, setRun] = useState(0);
  useEffect(() => {
    const t = window.setTimeout(() => setRun(1), 500);
    return () => window.clearTimeout(t);
  }, []);

  return (
    <a
      className="brand"
      href="/"
      aria-label="MOOR home"
      data-run={run > 0}
      onMouseEnter={() => setRun((n) => n + 1)}
      key={run}
    >
      <MoorMark />
      <span className="brand__word" aria-hidden="true">
        {WORD.map((l, i) => (
          <span key={i} style={{ ['--i' as string]: i }}>
            {l}
          </span>
        ))}
      </span>
    </a>
  );
}

/** Full-page wait screen with the mark chomping; used on first load and while a network loads. */
export function ChompLoader({
  label,
  children,
  leaving = false,
  solid = false,
}: {
  label: string;
  children?: ReactNode;
  leaving?: boolean;
  solid?: boolean;
}) {
  return (
    <div
      className={`netload${solid ? ' netload--solid' : ''}${leaving ? ' is-leaving' : ''}`}
      role="status"
      aria-live="polite"
      aria-label={label}
    >
      <div className="netload__card">
        <span className="netload__brand">
          <MoorMark size={64} chomping />
          <span className="netload__word" aria-hidden="true">
            {WORD.map((l, i) => (
              <span key={i} style={{ ['--i' as string]: i }}>
                {l}
              </span>
            ))}
          </span>
        </span>
        {children}
      </div>
    </div>
  );
}
