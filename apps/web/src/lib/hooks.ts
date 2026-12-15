import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

/** A value that shows for a moment, then clears; restarting cancels the previous timer. */
export function useFlash<T>(empty: T) {
  const [value, setValue] = useState<T>(empty);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const flash = useCallback(
    (v: T, ms = 1400) => {
      window.clearTimeout(timer.current);
      setValue(v);
      timer.current = window.setTimeout(() => setValue(empty), ms);
    },
    [empty],
  );
  return [value, flash] as const;
}

/** Runs a callback after a delay unless the component unmounts first. */
export function useLater() {
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return useCallback((fn: () => void, ms: number) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(fn, ms);
  }, []);
}

const EXIT_MS = 160;

/**
 * Plays a short exit before a pointer-driven close. Keyboard closes stay instant, and so does
 * everything when the user asks for reduced motion.
 */
export function useExit(onClose: () => void) {
  const [leaving, setLeaving] = useState(false);
  const later = useLater();
  const leave = useCallback(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      onClose();
      return;
    }
    setLeaving(true);
    later(onClose, EXIT_MS);
  }, [onClose, later]);
  return [leaving, leave] as const;
}

const FOCUSABLE =
  'button:not([disabled]), input:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

/** Keeps Tab inside a modal panel and hands focus back to whatever opened it. */
export function useDialogFocus(panel: RefObject<HTMLElement | null>) {
  // Read during the first render, before autoFocus inside the panel moves focus away from the opener.
  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || !panel.current) return;
      const root = panel.current;
      // Tab stops on one radio per group (the checked one), so the other radios can't be the first or last stop.
      const checkedGroups = new Set(
        [...root.querySelectorAll<HTMLInputElement>('input[type="radio"]:checked')].map(
          (r) => r.name,
        ),
      );
      const items = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
        (el) =>
          !(
            el instanceof HTMLInputElement &&
            el.type === 'radio' &&
            !el.checked &&
            checkedGroups.has(el.name)
          ),
      );
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (!first || !last) return;
      const inside = root.contains(document.activeElement);
      if (e.shiftKey && (document.activeElement === first || !inside)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (document.activeElement === last || !inside)) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    const el = panel.current;
    return () => {
      document.removeEventListener('keydown', onKey);
      // Checked a tick later: StrictMode re-runs this effect without removing the panel, and focus must stay inside it then.
      window.setTimeout(() => {
        if (el?.isConnected) return;
        // The opener may have turned disabled meanwhile (e.g. "Review swap" once the amount clears).
        const target =
          opener?.isConnected && !opener.matches(':disabled')
            ? opener
            : (document.querySelector<HTMLElement>('#panel .act:not(:disabled)') ??
              document.getElementById('main'));
        target?.focus();
      }, 0);
    };
  }, [panel, opener]);
}

/**
 * A button that opens a list of choices. Opening focuses the current choice, arrow keys move between
 * choices, and Escape or picking one hands focus back to the button.
 */
export function usePopover() {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const items = () => [
      ...(root.current?.querySelectorAll<HTMLButtonElement>('[data-choice]:not(:disabled)') ?? []),
    ];
    const search = root.current?.querySelector<HTMLInputElement>('[data-search]');
    const current =
      items().find((b) => {
        const c = b.getAttribute('aria-current');
        return c !== null && c !== 'false';
      }) ?? items()[0];
    (search ?? current)?.focus();
    // A review sheet opened from inside the popover sits on top; clicks and Escape there belong to the sheet.
    const onTop = () => !!document.querySelector('.sheet');
    const onDown = (e: MouseEvent) => {
      if (!onTop() && !root.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (onTop()) return;
      if (e.key === 'Escape') {
        setOpen(false);
        trigger.current?.focus();
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
      const list = items();
      if (!list.length) return;
      const i = list.indexOf(document.activeElement as HTMLButtonElement);
      // In the search box Home and End move the text cursor; Up and Down step into the list.
      if (i === -1 && (e.key === 'Home' || e.key === 'End')) return;
      e.preventDefault();
      if (i === -1) {
        list[e.key === 'ArrowUp' ? list.length - 1 : 0]?.focus();
        return;
      }
      const next =
        e.key === 'Home'
          ? 0
          : e.key === 'End'
            ? list.length - 1
            : (i + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length;
      list[next]?.focus();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const pick = useCallback(() => {
    setOpen(false);
    trigger.current?.focus();
  }, []);
  return { open, setOpen, root, trigger, pick };
}
