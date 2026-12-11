import { useEffect, useLayoutEffect, useRef } from 'react';

/** Match the public pager's viewport anchor and preventScroll focus fallback, including AdminJS's scroll owner. */
export default function useListScrollStability(loading, query) {
  const footer = useRef(null);
  const pending = useRef(null);
  useEffect(() => {
    const cancel = () => {
      pending.current = null;
    };
    const key = (event) => {
      if (['Tab', 'PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', ' '].includes(event.key)) cancel();
    };
    const pointer = (event) => {
      if (!footer.current?.contains(event.target)) cancel();
    };
    document.addEventListener('wheel', cancel, { passive: true });
    document.addEventListener('touchmove', cancel, { passive: true });
    document.addEventListener('keydown', key);
    document.addEventListener('pointerdown', pointer);
    return () => {
      document.removeEventListener('wheel', cancel);
      document.removeEventListener('touchmove', cancel);
      document.removeEventListener('keydown', key);
      document.removeEventListener('pointerdown', pointer);
    };
  }, []);
  useLayoutEffect(() => {
    const anchor = pending.current;
    if (!anchor || !footer.current) return;
    // Browser anchoring may already have compensated; correct only the remaining displacement.
    for (const owner of anchor.owners) {
      const movement = footer.current.getBoundingClientRect().top - anchor.top;
      owner.scrollTop += movement;
    }
    const movement = footer.current.getBoundingClientRect().top - anchor.top;
    if (Math.abs(movement) > 0.5) window.scrollBy({ top: movement, left: 0, behavior: 'instant' });
    if (!loading) {
      pending.current = null;
      // Never reclaim focus after the user has deliberately moved it elsewhere.
      if (anchor.source && (document.activeElement === document.body || document.activeElement === anchor.source)) {
        const source =
          anchor.source?.isConnected && !anchor.source.disabled
            ? anchor.source
            : footer.current.querySelector('[aria-current="page"]');
        source?.focus({ preventScroll: true });
      }
    }
  }, [loading, query]);
  const capture = (source) => {
    if (!footer.current) return;
    const owners = [];
    for (
      let node = footer.current.parentElement;
      node && node !== document.scrollingElement;
      node = node.parentElement
    ) {
      if (/(auto|scroll)/.test(getComputedStyle(node).overflowY)) owners.push(node);
    }
    pending.current = { source, owners, top: footer.current.getBoundingClientRect().top };
  };
  return { footer, capture };
}
