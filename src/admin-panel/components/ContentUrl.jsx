import React, { useEffect, useRef, useState } from 'react';
import { Icon } from '@adminjs/design-system';

/** Keep the original href and clipboard text; shorten only the visible presentation. */
export default function ContentUrl({ value, label, showComplete = false }) {
  const [copied, setCopied] = useState(false),
    [copyError, setCopyError] = useState(false);
  const reset = useRef(null),
    mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(reset.current);
    };
  }, []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      if (!mounted.current) return;
      setCopied(true);
      setCopyError(false);
      clearTimeout(reset.current);
      reset.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      if (mounted.current) setCopyError(true);
    }
  };
  const short = value.replace(/^https?:\/\//i, '');
  return (
    <div className="splice-content-url">
      <div className={`splice-content-url-row${showComplete ? ' is-complete' : ''}`}>
        <a
          href={value}
          target="_blank"
          rel="noopener noreferrer"
          title={value}
          aria-label={`${label}: ${value} (opens in a new tab)`}
        >
          {showComplete ? value : short}
        </a>
        <button
          type="button"
          className="splice-content-url-copy"
          onClick={copy}
          title={copied ? 'Copied' : 'Copy complete URL'}
          aria-label={`Copy complete URL for ${label}: ${value}`}
        >
          <Icon icon={copied ? 'Check' : 'Copy'} />
        </button>
      </div>
      <details className="splice-content-url-full">
        <summary>Full URL</summary>
        <input
          type="text"
          readOnly
          value={value}
          aria-label={`Complete URL for ${label}`}
          onFocus={(event) => event.currentTarget.select()}
        />
      </details>
      <span className="splice-content-url-status" role="status">
        {copied ? 'Copied' : ''}
      </span>
      {copyError && (
        <p className="splice-content-url-error" role="alert">
          Copy unavailable. Open Full URL to select and copy the original address.
        </p>
      )}
    </div>
  );
}
