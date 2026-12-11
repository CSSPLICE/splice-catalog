import React, { useEffect, useState } from 'react';

export default function ResourceListPagination({ page, perPage, total, loading, onChange, footerRef }) {
  const pages = Math.max(1, Math.ceil(total / perPage));
  const [target, setTarget] = useState(String(page));
  useEffect(() => setTarget(String(page)), [page]);
  const numbers = [...new Set([1, ...Array.from({ length: 5 }, (_, index) => page - 2 + index), pages])]
    .filter((number) => number >= 1 && number <= pages)
    .sort((a, b) => a - b);
  const changePage = (next, source) => onChange({ page: String(next) }, source);
  return (
    <footer ref={footerRef} className="splice-admin-list-footer" aria-busy={loading}>
      <nav aria-label="Resource pages" className="splice-admin-list-pages">
        <button type="button" disabled={loading || page <= 1} onClick={(event) => changePage(1, event.currentTarget)}>
          « First
        </button>
        <button
          type="button"
          disabled={loading || page <= 1}
          onClick={(event) => changePage(page - 1, event.currentTarget)}
        >
          ‹ Prev
        </button>
        {numbers.map((number, index) => (
          <React.Fragment key={number}>
            {index > 0 && number > numbers[index - 1] + 1 && <span aria-hidden="true">…</span>}
            <button
              type="button"
              aria-label={`Page ${number}`}
              aria-current={page === number ? 'page' : undefined}
              disabled={loading}
              onClick={(event) => changePage(number, event.currentTarget)}
            >
              {number}
            </button>
          </React.Fragment>
        ))}
        <button
          type="button"
          disabled={loading || page >= pages}
          onClick={(event) => changePage(page + 1, event.currentTarget)}
        >
          Next ›
        </button>
        <button
          type="button"
          disabled={loading || page >= pages}
          onClick={(event) => changePage(pages, event.currentTarget)}
        >
          Last »
        </button>
      </nav>
      <div className="splice-admin-list-page-options">
        <label>
          Rows per page{' '}
          <select
            aria-label="Rows per page"
            value={perPage}
            disabled={loading}
            onChange={(event) => onChange({ perPage: event.target.value, page: '1' }, event.currentTarget)}
          >
            {[...new Set([10, 25, 50, 100, perPage])]
              .sort((a, b) => a - b)
              .map((size) => (
                <option key={size}>{size}</option>
              ))}
          </select>
        </label>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (event.currentTarget.reportValidity()) changePage(Number(target), document.activeElement);
          }}
        >
          <label>
            Go to page{' '}
            <input
              type="number"
              aria-label="Go to page"
              min="1"
              max={pages}
              required
              step="1"
              value={target}
              disabled={loading}
              onChange={(event) => setTarget(event.target.value)}
            />
          </label>
          <span>of {pages.toLocaleString()}</span>
          <button disabled={loading} type="submit">
            Go
          </button>
        </form>
      </div>
    </footer>
  );
}
