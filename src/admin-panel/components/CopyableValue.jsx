import React, { useEffect, useRef, useState } from 'react';
import { Icon } from '@adminjs/design-system';

/** One copy control and feedback presentation for complete URLs and semantic identifiers. */
export default function CopyableValue({ value, label, kind = 'ID', children }) {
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
  return (
    <div className="splice-content-url">
      <div className="splice-content-url-row">
        {children || (
          <span className="splice-content-copy-value" title={value}>
            {value}
          </span>
        )}
        <button
          type="button"
          className="splice-content-url-copy"
          onClick={copy}
          title={copied ? 'Copied' : `Copy complete ${kind}`}
          aria-label={`Copy complete ${kind} for ${label}: ${value}`}
        >
          <Icon icon={copied ? 'Check' : 'Copy'} />
        </button>
      </div>
      <span className="splice-content-url-status" role="status">
        {copied ? 'Copied' : ''}
      </span>
      {copyError && (
        <p className="splice-content-url-error" role="alert">
          {kind === 'URL'
            ? 'Copy unavailable. Use the link’s context menu to copy the original address.'
            : 'Copy unavailable. Select and copy the original identifier.'}
        </p>
      )}
    </div>
  );
}
