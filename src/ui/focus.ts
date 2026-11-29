const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

/** Visible, tabbable elements inside `root`, in DOM order. */
export function focusableWithin(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((element) => {
    if (element.hasAttribute('hidden')) return false;
    if (element.closest('[hidden]')) return false;
    return element.getClientRects().length > 0 || element === root.ownerDocument.activeElement;
  });
}

/**
 * Keeps Tab/Shift+Tab inside `root`. Returns true when the event was handled
 * (and prevented) so callers can stop propagation if needed.
 */
export function handleFocusTrap(root: HTMLElement, event: KeyboardEvent): boolean {
  if (event.key !== 'Tab') return false;

  const focusable = focusableWithin(root);
  if (focusable.length === 0) {
    event.preventDefault();
    root.focus({ preventScroll: true });
    return true;
  }

  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const active = root.ownerDocument.activeElement;
  if (!first || !last) return false;

  if (event.shiftKey) {
    if (active === first || !root.contains(active)) {
      event.preventDefault();
      last.focus({ preventScroll: true });
      return true;
    }
    return false;
  }

  if (active === last || !root.contains(active)) {
    event.preventDefault();
    first.focus({ preventScroll: true });
    return true;
  }

  return false;
}

/** Restores focus to a previously saved element when it is still connected. */
export function restoreFocus(element: HTMLElement | null): void {
  if (element && element.isConnected) {
    element.focus({ preventScroll: true });
  }
}
