import React from 'react';
import CopyableValue from './CopyableValue';

/** Shorten only the display; relative review links copy the current application's full URL. */
export default function ContentUrl({ value, label, relative = false }) {
  const complete = relative ? new URL(value, window.location.origin).href : value;
  const short = value.replace(/^https?:\/\//i, '');
  return (
    <CopyableValue value={complete} label={label} kind="URL">
      <a
        href={value}
        target={relative ? undefined : '_blank'}
        rel={relative ? undefined : 'noopener noreferrer'}
        title={complete}
        aria-label={`${label}: ${complete}${relative ? '' : ' (opens in a new tab)'}`}
      >
        {short}
      </a>
    </CopyableValue>
  );
}
