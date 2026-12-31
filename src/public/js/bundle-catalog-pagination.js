(() => {
  const table = document.querySelector('[data-bundle-results]');
  const sort = document.getElementById('bundleSort');
  let page = Number(table.dataset.page);
  let size = Number(table.dataset.pageSize);

  function navigate() {
    const url = new URL(location.href);
    for (const [key, value] of Object.entries({
      page: page === 1 ? '' : page,
      itemsPerPage: size === 25 ? '' : size,
      sort: sort.value,
    })) {
      if (value) url.searchParams.set(key, value);
      else url.searchParams.delete(key);
    }
    location.assign(url);
  }

  const pager = window.catalogPagination.create({
    getPage: () => page,
    setPage: (value) => {
      page = value;
    },
    getPageSize: () => size,
    setPageSize: (value) => {
      size = value;
    },
    onChange: navigate,
  });
  sort.addEventListener('change', () => {
    page = 1;
    navigate();
  });
  pager.render(Number(table.dataset.bundleResults));
  for (const toggle of table.querySelectorAll('.catalog-row-actions-toggle')) {
    window.bootstrap?.Dropdown.getOrCreateInstance(toggle, { popperConfig: { strategy: 'fixed' } });
  }
  for (const link of table.querySelectorAll('a[data-catalog-return-link]')) {
    const url = new URL(link.href);
    url.searchParams.set('returnTo', location.pathname + location.search);
    link.href = url.pathname + url.search;
  }
})();
