import type { AnchorHTMLAttributes } from 'react';

import { followLink } from '../lib/router';

const isExternal = (href: string) => href.startsWith('https://') || href.startsWith('http://');

/**
 * An anchor for both kinds of link: in-app paths navigate without a reload, and outside addresses open in a new tab
 * with no opener and no referrer.
 */
export function Link({
  href,
  onClick,
  ...rest
}: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  if (isExternal(href)) {
    return <a href={href} target="_blank" rel="noopener noreferrer" onClick={onClick} {...rest} />;
  }
  return (
    <a
      href={href}
      onClick={(e) => {
        onClick?.(e);
        followLink(e);
      }}
      {...rest}
    />
  );
}
