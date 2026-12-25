// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { ref, type Ref } from 'vue';

// Soft-keyboard detector: a `keyboardOpen` ref, mirrored to
// `data-keyboard-open` on <html>. Not for positioning math: the shell is
// 100dvh, and iOS 26 visualViewport reports phantom offsets after dismiss.

const keyboardOpen = ref(false);

// Above the ~80px Android URL bar, below every soft keyboard measured.
const KEYBOARD_HEIGHT_THRESHOLD_PX = 150;

let initialized = false;

export interface VisualViewportState {
  keyboardOpen: Ref<boolean>;
}

export function installVisualViewport(): void {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;

  const root = document.documentElement;

  const isTextInputFocused = (): boolean => {
    const el = document.activeElement;
    if (!(el instanceof HTMLElement)) return false;
    if (el.tagName === 'TEXTAREA') return true;
    if (el.isContentEditable) return true;
    if (el.tagName === 'INPUT') {
      const type = (el as HTMLInputElement).type;
      return (
        type === 'text' ||
        type === 'search' ||
        type === 'email' ||
        type === 'tel' ||
        type === 'url' ||
        type === 'password' ||
        type === 'number'
      );
    }
    return false;
  };

  // Layout viewport height as last seen with the keyboard down at this width;
  // 0 until then. Not the tallest ever seen, or a window shortened by split
  // screen or Stage Manager would read as shrunk from then on.
  let fullWidth = 0;
  let fullHeight = 0;

  const update = () => {
    const vv = window.visualViewport;
    const height = vv ? vv.height : window.innerHeight;
    const offsetTop = vv ? vv.offsetTop : 0;
    // iOS can scroll the visual viewport instead of shrinking it (offsetTop),
    // and an iOS PWA may not resize it at all, hence the focus signal. Focus
    // is a false positive on desktop, with no visible effect there.
    const heightOpen = window.innerHeight - height > KEYBOARD_HEIGHT_THRESHOLD_PX;
    const offsetOpen = offsetTop > 50;
    const focusOpen = isTextInputFocused();
    const open = heightOpen || offsetOpen || focusOpen;
    keyboardOpen.value = open;
    if (open) root.setAttribute('data-keyboard-open', 'true');
    else root.removeAttribute('data-keyboard-open');
    // A browser's keyboard-reveal can scroll the document despite
    // overflow:hidden and leave it scrolled after dismiss (#581), so it snaps
    // home. Keyboard up, only once the layout viewport has shrunk: iOS Safari
    // in a tab scrolls by the height of its floating bars (#1592). Unshrunk,
    // the scroll is what lifts the input bar above the keyboard.
    if (root.clientWidth !== fullWidth) {
      fullWidth = root.clientWidth;
      fullHeight = 0;
    }
    if (!open) fullHeight = root.clientHeight;
    const layoutShrunk = fullHeight - root.clientHeight > KEYBOARD_HEIGHT_THRESHOLD_PX;
    if (!open || layoutShrunk) {
      const se = document.scrollingElement;
      if (se && se.scrollTop > 0) se.scrollTop = 0;
    }
  };

  update();

  const vv = window.visualViewport;
  if (vv) {
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
  }
  // Some mobile browsers do not fire visualViewport events reliably.
  window.addEventListener('resize', update);
  // A document scroll need not move the visual viewport.
  window.addEventListener('scroll', update, { passive: true });
  window.addEventListener('orientationchange', update);
  // The focusout delay lets focus land on another input first, so moving
  // between fields does not flicker keyboardOpen.
  document.addEventListener('focusin', update, true);
  document.addEventListener(
    'focusout',
    () => {
      setTimeout(update, 50);
    },
    true,
  );
}

export function useVisualViewport(): VisualViewportState {
  installVisualViewport();
  return { keyboardOpen };
}
