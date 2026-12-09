import React, { useEffect, useId, useRef } from 'react';
import { Icon } from '@adminjs/design-system';

/** A native disclosure in the top layer, outside every table overflow/stacking context. */
export default function ResourceRowActions({ recordId, menuRef, children }) {
  const popup = useRef(null);
  const id = useId();
  useEffect(() => {
    const menu = menuRef.current;
    const panel = popup.current;
    const trigger = menu.querySelector('summary');
    const close = (restore = false) => {
      menu.open = false;
      if (panel.matches(':popover-open')) panel.hidePopover();
      trigger.setAttribute('aria-expanded', 'false');
      if (restore) trigger.focus({ preventScroll: true });
    };
    const place = () => {
      if (!menu.open || !panel.matches(':popover-open')) return;
      const anchor = trigger.getBoundingClientRect();
      const viewport = window.visualViewport;
      const left = viewport?.offsetLeft || 0;
      const top = viewport?.offsetTop || 0;
      const width = viewport?.width || window.innerWidth;
      const height = viewport?.height || window.innerHeight;
      const table = menu.closest('.splice-admin-list-table').getBoundingClientRect();
      if (
        anchor.bottom < Math.max(top, table.top) ||
        anchor.top > Math.min(top + height, table.bottom) ||
        anchor.right < Math.max(left, table.left) ||
        anchor.left > Math.min(left + width, table.right)
      ) {
        close();
        return;
      }
      const gap = 6,
        edge = 8;
      const below = Math.max(0, top + height - edge - anchor.bottom - gap);
      const above = Math.max(0, anchor.top - top - edge - gap);
      const desired = panel.scrollHeight + 2;
      const upward = below < desired && above > below;
      panel.style.maxHeight = `${upward ? above : below}px`;
      const bounds = panel.getBoundingClientRect();
      panel.style.left = `${Math.max(left + edge, Math.min(anchor.right - bounds.width, left + width - bounds.width - edge))}px`;
      panel.style.top = `${upward ? anchor.top - gap - bounds.height : anchor.bottom + gap}px`;
      panel.dataset.placement = upward ? 'up' : 'down';
    };
    const toggle = () => {
      trigger.setAttribute('aria-expanded', String(menu.open));
      if (menu.open) {
        if (!panel.matches(':popover-open')) panel.showPopover();
        place();
      } else if (panel.matches(':popover-open')) panel.hidePopover();
    };
    const outside = (event) => {
      if (menu.open && !menu.contains(event.target)) close();
    };
    const activate = (event) => {
      // Open synchronously so a quick Tab follows the first action, rather than
      // racing the browser's queued details toggle event.
      event.preventDefault();
      menu.open = !menu.open;
      toggle();
    };
    const keyboard = (event) => {
      if (event.key === 'Escape' && menu.open) {
        event.preventDefault();
        event.stopPropagation();
        close(true);
      }
    };
    const click = (event) => {
      if (event.target.closest('a, button')) close();
    };
    menu.addEventListener('toggle', toggle);
    trigger.addEventListener('click', activate);
    menu.addEventListener('keydown', keyboard);
    panel.addEventListener('click', click);
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    window.visualViewport?.addEventListener('resize', place);
    const observer = new ResizeObserver(place);
    observer.observe(panel);
    return () => {
      if (panel.matches(':popover-open')) panel.hidePopover();
      observer.disconnect();
      menu.removeEventListener('toggle', toggle);
      trigger.removeEventListener('click', activate);
      menu.removeEventListener('keydown', keyboard);
      panel.removeEventListener('click', click);
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
      window.visualViewport?.removeEventListener('resize', place);
    };
  }, [menuRef]);
  return (
    <details ref={menuRef} className="splice-admin-row-actions">
      <summary
        aria-label={`Actions for record ${recordId}`}
        aria-controls={id}
        aria-expanded="false"
        data-testid="actions-dropdown"
      >
        <Icon icon="MoreHorizontal" />
      </summary>
      <div
        ref={popup}
        id={id}
        popover="manual"
        className="splice-admin-row-action-links"
        aria-label={`Actions for record ${recordId}`}
      >
        {children}
      </div>
    </details>
  );
}
