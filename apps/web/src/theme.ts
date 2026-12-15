import { useState } from 'react';

export type ThemePref = 'light' | 'dark' | 'system';

// public/theme.js applies the saved choice before first paint with the same key and the same rules.
const KEY = 'moor.theme';
const darkQuery = () => window.matchMedia('(prefers-color-scheme: dark)');

export function readThemePref(): ThemePref {
  try {
    const saved = localStorage.getItem(KEY);
    if (saved === 'dark' || saved === 'system') return saved;
  } catch {
    // Storage blocked: the default applies.
  }
  return 'light';
}

function apply(pref: ThemePref) {
  const dark = pref === 'dark' || (pref === 'system' && darkQuery().matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute('content', dark ? '#0a0b0b' : '#f5f6f4');
}

/** Keeps "Match system" in step when the OS switches between light and dark while the app is open. */
export function followSystemTheme() {
  darkQuery().addEventListener('change', () => {
    if (readThemePref() === 'system') apply('system');
  });
}

/** The theme choice for Settings: a display preference, saved on this device only. */
export function useTheme(): [ThemePref, (pref: ThemePref) => void] {
  const [pref, setPref] = useState(readThemePref);
  const choose = (next: ThemePref) => {
    try {
      localStorage.setItem(KEY, next);
    } catch {
      // Storage blocked: the choice holds until the page reloads.
    }
    // Cross-fade where the browser can and motion is welcome; otherwise switch at once.
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!still && typeof document.startViewTransition === 'function')
      document.startViewTransition(() => apply(next));
    else apply(next);
    setPref(next);
  };
  return [pref, choose];
}
