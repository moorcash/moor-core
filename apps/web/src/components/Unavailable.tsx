import type { ReactNode } from 'react';
import { Shield } from './Shield';

type Props = { title: string; text: string; kind?: 'public' | 'private'; children?: ReactNode };

/**
 * Takes a feature's place when a live pool lacks the contract it needs (a swap router, say), so nothing on screen
 * pretends to work. A chain with no pool at all keeps its full screens instead, with the primary button disabled.
 */
export function Unavailable({ title, text, kind = 'public', children }: Props) {
  return (
    <div className="gate" role="status">
      <h2 className="gate__title">
        <Shield kind={kind} size={24} />
        {title}
      </h2>
      <p className="gate__text">{text}</p>
      {children}
    </div>
  );
}
