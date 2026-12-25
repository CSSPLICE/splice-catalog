/* Shared pager extracted from fix/catalog-usability commit
 * 984fdce2835c45475a5f93ccb34e3de3ba25d1c8. Keep its page window,
 * persistent controls, focus fallback and viewport-relative scroll correction.
 * Catalog adapters own rows/search, URL state and administration separately. */
(() => {
  const pageSizes = [10, 25, 50, 100];
  function readState(search = location.search) {
    const params = new URLSearchParams(search);
    const page = Number(params.get('page'));
    const size = params.get('itemsPerPage');
    return {
      page: Number.isSafeInteger(page) && page > 0 ? page : 1,
      pageSize: pageSizes.some((value) => String(value) === size) ? Number(size) : 25,
    };
  }

  function create(adapter) {
    const container = document.querySelector('.pagination');
    const numbers = document.getElementById('catalogPageNumbers');
    const input = document.getElementById('catalogPageInput');
    const form = document.getElementById('catalogPageForm');
    const error = document.getElementById('catalogPageError');
    const size = document.getElementById('itemsPerPage');
    const go = document.getElementById('catalogPageGo');
    const actions = Object.fromEntries(
      [...container.querySelectorAll('[data-page-action]')].map((button) => [button.dataset.pageAction, button]),
    );
    let blocked = false;
    let total = 0;
    const pageCount = () => Math.ceil(total / adapter.getPageSize());
    function clearError() {
      input.removeAttribute('aria-invalid');
      input.classList.remove('is-invalid');
      error.textContent = '';
      error.hidden = true;
    }
    function render(count = total) {
      total = count;
      container.setAttribute('aria-busy', 'false');
      const pages = pageCount();
      const page = Math.max(1, Math.min(adapter.getPage(), pages || 1));
      adapter.setPage(page);
      actions.first.disabled = actions.previous.disabled = blocked || page <= 1 || !pages;
      actions.last.disabled = actions.next.disabled = blocked || page >= pages;
      input.disabled = go.disabled = blocked || pages === 0;
      size.disabled = blocked;
      size.value = String(adapter.getPageSize());
      input.value = pages ? String(page) : '';
      document.getElementById('catalogPageTotal').textContent = `of ${pages}`;
      const start = (page - 1) * adapter.getPageSize();
      document.getElementById('recordCount').textContent =
        `Showing ${total ? start + 1 : 0}–${Math.min(start + adapter.getPageSize(), total)} of ${total} results`;
      clearError();
      numbers.replaceChildren();
      // Five nearby pages, shifted at the boundaries, plus endpoint numbers.
      const first = Math.max(1, Math.min(page - 2, pages - 4));
      const last = Math.min(pages, first + 4);
      const visible = new Set(pages ? [1, pages] : []);
      for (let number = first; number <= last; number++) visible.add(number);
      let previous = 0;
      [...visible]
        .sort((a, b) => a - b)
        .forEach((number) => {
          if (previous && number - previous > 1) {
            const gap = document.createElement('li');
            gap.className = 'ellipsis';
            gap.textContent = '…';
            gap.setAttribute('aria-hidden', 'true');
            numbers.append(gap);
          }
          const item = document.createElement('li');
          const button = document.createElement('button');
          button.type = 'button';
          button.className = `page-link${number === page ? ' active' : ''}`;
          button.dataset.pageNumber = number;
          button.textContent = number;
          button.disabled = blocked;
          button.setAttribute('aria-label', `Page ${number}`);
          if (number === page) button.setAttribute('aria-current', 'page');
          item.append(button);
          numbers.append(item);
          previous = number;
        });
    }
    function changePage(page, source) {
      if (blocked || !Number.isSafeInteger(page) || page < 1 || page > pageCount()) return;
      if (page === adapter.getPage()) {
        input.value = String(page);
        clearError();
        return;
      }
      const previousTop = container.getBoundingClientRect().top;
      adapter.setPage(page);
      adapter.onChange();
      const focusTarget =
        source?.isConnected && !source.disabled ? source : numbers.querySelector('[aria-current="page"]');
      focusTarget?.focus({ preventScroll: true });
      const movement = container.getBoundingClientRect().top - previousTop;
      window.scrollBy({ top: movement, left: 0, behavior: 'instant' });
    }
    container.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-page-action], button[data-page-number]');
      if (!button || button.disabled || blocked) return;
      const targets = { first: 1, previous: adapter.getPage() - 1, next: adapter.getPage() + 1, last: pageCount() };
      changePage(
        button.dataset.pageAction ? targets[button.dataset.pageAction] : Number(button.dataset.pageNumber),
        button,
      );
    });
    input.addEventListener('input', clearError);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (blocked || !pageCount()) return;
      const value = input.value.trim();
      const page = Number(value);
      if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(page) || page < 1 || page > pageCount()) {
        input.setAttribute('aria-invalid', 'true');
        input.classList.add('is-invalid');
        error.textContent = `Enter a whole page number from 1 to ${pageCount()}.`;
        error.hidden = false;
        input.focus({ preventScroll: true });
        return;
      }
      changePage(page, document.activeElement);
    });
    size.addEventListener('change', () => {
      if (blocked) {
        size.value = String(adapter.getPageSize());
        return;
      }
      adapter.setPageSize(pageSizes.includes(Number(size.value)) ? Number(size.value) : 25);
      adapter.setPage(1);
      adapter.onChange();
    });
    return {
      render,
      setBlocked(value) {
        if (blocked === value) return;
        blocked = value;
        render();
      },
    };
  }
  window.catalogPagination = { create, readState };

  // Public adapter for the existing server-rendered Tools/Dataset tables.
  // Retain row nodes (including escaped links/metadata), never serialize entities.
  document.addEventListener('DOMContentLoaded', () => {
    let table = document.querySelector('table[data-catalog-paginated]');
    if (!table) return;
    const catalog = table.dataset.catalogPaginated;
    const rowSelector = 'tr[data-catalog-record-id], tr[data-catalog-demonstration]';
    let rows = [...table.tBodies[0].querySelectorAll(rowSelector)];
    let { page, pageSize } = readState();
    function returnLinks() {
      const returnTo = location.pathname + location.search + location.hash;
      rows.forEach((row) => {
        row.querySelectorAll('a[data-usage-entry-click], .catalog-row-edit, a[data-catalog-return-link]').forEach((link) => {
          const url = new URL(link.href);
          url.searchParams.set('returnTo', returnTo);
          link.href = url.pathname + url.search;
        });
      });
    }
    function updateURL() {
      const params = new URLSearchParams(location.search);
      params.delete('page');
      params.delete('itemsPerPage');
      if (page > 1) params.set('page', String(page));
      if (pageSize !== 25) params.set('itemsPerPage', String(pageSize));
      const query = params.toString();
      const url = location.pathname + (query ? '?' + query : '') + location.hash;
      if (url !== location.pathname + location.search + location.hash) history.replaceState(null, '', url);
      returnLinks();
    }
    function disposeDropdowns() {
      table.querySelectorAll('.catalog-row-actions-toggle').forEach((toggle) => {
        window.bootstrap?.Dropdown.getInstance(toggle)?.dispose();
      });
    }
    function render() {
      pager.render(rows.length);
      disposeDropdowns();
      const start = (page - 1) * pageSize;
      const visible = rows.slice(start, start + pageSize);
      visible.forEach((row, index) => {
        row.querySelector('[data-catalog-row-number]').textContent = String(start + index + 1);
      });
      table.tBodies[0].replaceChildren(...visible);
      if (!rows.length) {
        const row = table.tBodies[0].insertRow();
        const cell = row.insertCell();
        cell.colSpan = table.tHead.rows[0].cells.length;
        cell.className = 'text-center';
        cell.textContent = table.dataset.catalogEmptyMessage || 'No results found.';
      }
      updateURL();
      document.dispatchEvent(new Event('catalog:page-rendered'));
    }
    const pager = create({
      getPage: () => page,
      setPage: (value) => {
        page = value;
      },
      getPageSize: () => pageSize,
      setPageSize: (value) => {
        pageSize = value;
      },
      onChange: render,
    });
    window.catalogTablePagination = {
      allRows: () => rows.filter((row) => row.hasAttribute('data-catalog-record-id')),
      visibleRows: () => [...table.tBodies[0].querySelectorAll('tr[data-catalog-record-id]')],
      setBlocked: pager.setBlocked,
      replaceTable(next) {
        if (next.dataset.catalogPaginated !== catalog) throw new Error('Catalog mismatch');
        disposeDropdowns();
        table.replaceWith(next);
        table = next;
        rows = [...table.tBodies[0].querySelectorAll(rowSelector)];
        render();
      },
    };
    window.addEventListener('hashchange', returnLinks);
    window.addEventListener('popstate', () => {
      ({ page, pageSize } = readState());
      render();
    });
    render();
  });
})();
