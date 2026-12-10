import React, { useId, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '@adminjs/design-system';

/** Measure rendered wrapping at the current card width, without changing the stored text. */
export default function ContentDescription({ children }) {
  const text = useRef(null),
    id = useId();
  const [expanded, setExpanded] = useState(false),
    [overflows, setOverflows] = useState(false);
  useLayoutEffect(() => {
    const node = text.current;
    let active = true;
    const measure = () => {
      if (!active) return;
      const limit = parseFloat(getComputedStyle(node).lineHeight) * 4;
      const clipped = node.scrollHeight > limit + 1;
      setOverflows(clipped);
      if (!clipped) setExpanded(false);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    // Font loading can change wrapping without changing a clamped element's dimensions.
    document.fonts?.ready.then(measure);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [children]);
  return (
    <>
      <div ref={text} id={id} className={`splice-content-description-text${expanded ? ' is-expanded' : ''}`}>
        {children}
      </div>
      {overflows && (
        <button
          type="button"
          className="splice-content-description-toggle"
          aria-expanded={expanded}
          aria-controls={id}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? 'See less' : 'See more'}
          <Icon icon={expanded ? 'ChevronUp' : 'ChevronDown'} size={14} />
        </button>
      )}
    </>
  );
}
