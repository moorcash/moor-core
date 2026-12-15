/**
 * A history-API router for the few pages the app has (the swap screen, docs, the legal pages). It keeps no state of
 * its own: the current path is read from `location`, so back, forward and reload all agree with what is shown.
 */

import { useLayoutEffect, useSyncExternalStore, type MouseEvent } from 'react';

import { trimTrailingSlashes } from './text';

const NAVIGATE = 'moor:navigate';

/** `/docs/fees/` and `/docs/fees` are the same page; the root stays `/`. */
export function normalizePath(pathname: string): string {
  return trimTrailingSlashes(pathname) || '/';
}

function subscribe(onChange: () => void) {
  window.addEventListener('popstate', onChange);
  window.addEventListener(NAVIGATE, onChange);
  return () => {
    window.removeEventListener('popstate', onChange);
    window.removeEventListener(NAVIGATE, onChange);
  };
}

const currentPath = () => normalizePath(window.location.pathname);

/** The current path, normalized; re-renders on every navigation, back and forward included. */
export function usePath(): string {
  return useSyncExternalStore(subscribe, currentPath, () => '/');
}

/** Where the next rendered page should scroll to: its top, a heading id, or nowhere (back and forward). */
let pendingScroll: string | null = null;

function scrollToHash(hash: string) {
  const target = hash ? document.getElementById(decodeURIComponent(hash)) : null;
  if (target) target.scrollIntoView();
  else window.scrollTo(0, 0);
}

/**
 * Moves to an in-app path. A new page starts at the top, or at the heading its hash names; back and forward leave the
 * browser's own scroll restoration alone.
 */
export function navigate(to: string) {
  const url = new URL(to, window.location.href);
  const hash = url.hash.slice(1);
  if (url.pathname === window.location.pathname && url.search === window.location.search) {
    if (url.hash !== window.location.hash)
      window.history.pushState(null, '', url.hash || url.pathname);
    scrollToHash(hash);
    return;
  }
  window.history.pushState(null, '', url.pathname + url.search + url.hash);
  pendingScroll = hash;
  window.dispatchEvent(new Event(NAVIGATE));
}

/**
 * The link that was clicked is usually gone after the page changes, which drops focus to `<body>`. Moving it to the
 * heading the hash names, or else to `#main`, lets keyboard users carry on from the new page and has screen readers
 * announce it.
 */
function focusNewPage(hash: string) {
  const target =
    (hash && document.getElementById(decodeURIComponent(hash))) || document.getElementById('main');
  if (!target) return;
  if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
  target.focus({ preventScroll: true });
}

/**
 * Call once, in the component that renders the page for `path`: scrolls and moves focus after the new page is on
 * screen. Back and forward leave both alone.
 */
export function useNavigationScroll(path: string) {
  useLayoutEffect(() => {
    if (pendingScroll === null) return;
    scrollToHash(pendingScroll);
    focusNewPage(pendingScroll);
    pendingScroll = null;
  }, [path]);
}

/** True when a click on a link should be left to the browser: new tab, new window, download, or another origin. */
function leaveToBrowser(e: MouseEvent<HTMLAnchorElement>): boolean {
  const a = e.currentTarget;
  return (
    e.defaultPrevented ||
    e.button !== 0 ||
    e.metaKey ||
    e.ctrlKey ||
    e.shiftKey ||
    e.altKey ||
    (a.target !== '' && a.target !== '_self') ||
    a.hasAttribute('download') ||
    a.origin !== window.location.origin
  );
}

/** Click handler for any same-origin link: navigates in place instead of reloading the page. */
export function followLink(e: MouseEvent<HTMLAnchorElement>) {
  if (leaveToBrowser(e)) return;
  e.preventDefault();
  navigate(e.currentTarget.getAttribute('href') ?? '/');
}
