import React, { useEffect, useState } from 'react';
import { ApiClient } from 'adminjs';
import { Icon } from '@adminjs/design-system';

const cards = [
  { key: 'retained', title: 'Retained Jobs', icon: 'Clipboard' },
  { key: 'completed', title: 'Completed', icon: 'CheckCircle', status: 'complete' },
  { key: 'failed', title: 'Failed', icon: 'AlertCircle', status: 'failed' },
];

export default function ValidationJobSummary({ records }) {
  const [counts, setCounts] = useState({});
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let active = true;
    setCounts({});
    const api = new ApiClient();
    // Every count is independent and global. No active table filters or page rows enter these requests.
    for (const card of cards) {
      api
        .resourceAction({
          resourceId: 'ValidationJob',
          actionName: 'list',
          params: { page: 1, perPage: 1, ...(card.status ? { 'filters.status': card.status } : {}) },
          timeout: 30000,
          headers: { 'Cache-Control': 'no-cache' },
        })
        .then(({ data }) => {
          if (
            data.notice?.type === 'error' ||
            data.redirectUrl ||
            !Number.isSafeInteger(data.meta?.total) ||
            data.meta.total < 0
          )
            throw new Error('Count unavailable');
          if (active) setCounts((previous) => ({ ...previous, [card.key]: data.meta.total }));
        })
        .catch(() => {
          if (active) setCounts((previous) => ({ ...previous, [card.key]: null }));
        });
    }
    return () => {
      active = false;
    };
  }, [records, refresh]);
  return (
    <section className="splice-admin-job-summary" aria-label="Retained validation job summary">
      <div className="splice-admin-job-summary-grid">
        {cards.map((card) => (
          <article className={`splice-admin-job-summary-card splice-admin-job-summary-${card.key}`} key={card.key}>
            <h2>
              <Icon icon={card.icon} />
              {card.title}
            </h2>
            <p aria-live="polite" aria-label={`${card.title} count`}>
              {counts[card.key] === undefined
                ? 'Loading…'
                : counts[card.key] === null
                  ? 'Unavailable'
                  : counts[card.key].toLocaleString('en-US')}
            </p>
          </article>
        ))}
      </div>
      <p className="splice-admin-job-count-note">
        Counts cover all retained jobs. In-memory, lost, and deleted jobs are not represented.
      </p>
      {Object.values(counts).includes(null) && (
        <button type="button" className="splice-admin-refresh-list" onClick={() => setRefresh((value) => value + 1)}>
          Refresh counts
        </button>
      )}
    </section>
  );
}
