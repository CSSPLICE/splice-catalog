import React from 'react';

/** Shared local date/time presentation; stored values and native forms remain untouched. */
export default function ResourceTimestamp({ value }) {
  const date = value ? new Date(value) : null;
  if (!date || !Number.isFinite(date.getTime())) return <span>{value || '—'}</span>;
  return (
    <time className="splice-admin-job-date" dateTime={date.toISOString()} title={date.toString()}>
      <span>{date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}</span>
      <span>{date.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false })}</span>
    </time>
  );
}
