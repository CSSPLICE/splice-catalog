(() => {
  const byId = (id) => document.getElementById(id);
  const toolbar = byId('catalogSelectionBar');
  if (!toolbar) return;

  const pageCheckbox = byId('catalogSelectPage');
  const matchingCheckbox = byId('catalogSelectMatching');
  const previewButton = byId('catalogBulkDelete');
  const clearButton = byId('catalogClearSelection');
  const preview = byId('bundleDeletePreview');
  const total = Number(toolbar.dataset.matched);
  const stateURL = new URL(toolbar.dataset.matchesUrl, location.origin);
  stateURL.searchParams.delete('sort');
  const key = `bundle-selection:${stateURL.pathname}${stateURL.search}`;
  let selected = new Map();
  try {
    selected = new Map(JSON.parse(sessionStorage.getItem(key) ?? '[]'));
  } catch {
    // Selection still works on the current page when browser storage is unavailable.
  }
  const visible = [...document.querySelectorAll('tr[data-catalog-record-id]')].map((row) => ({
    row,
    id: Number(row.dataset.catalogRecordId),
    title: row.querySelector('.bundle-title-link').textContent.trim(),
    checkbox: row.querySelector('.catalog-select-record'),
  }));
  let loading = false;

  function update(message) {
    for (const { row, id, checkbox } of visible) {
      checkbox.checked = selected.has(id);
      checkbox.disabled = loading;
      row.classList.toggle('catalog-row-selected', checkbox.checked);
    }
    const visibleSelected = visible.filter(({ id }) => selected.has(id)).length;
    pageCheckbox.disabled = loading || !visible.length;
    pageCheckbox.checked = visible.length > 0 && visibleSelected === visible.length;
    pageCheckbox.indeterminate = visibleSelected > 0 && visibleSelected < visible.length;
    matchingCheckbox.disabled = loading;
    matchingCheckbox.checked = selected.size === total;
    matchingCheckbox.indeterminate = selected.size > 0 && selected.size < total;
    previewButton.disabled = clearButton.disabled = loading || selected.size === 0;
    byId('catalogBulkDeleteLabel').textContent = `Delete records (${selected.size})`;
    byId('catalogSelectionSummary').textContent = message ?? `${selected.size} selected across all pages`;
    toolbar.hidden = false;
    try {
      if (selected.size) sessionStorage.setItem(key, JSON.stringify([...selected]));
      else sessionStorage.removeItem(key);
    } catch {
      // Keep selection on this page.
    }
  }

  for (const { id, title, checkbox } of visible) {
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) selected.set(id, title);
      else selected.delete(id);
      update();
    });
  }
  pageCheckbox.addEventListener('change', () => {
    for (const { id, title } of visible) {
      if (pageCheckbox.checked) selected.set(id, title);
      else selected.delete(id);
    }
    update();
  });
  matchingCheckbox.addEventListener('change', async () => {
    if (!matchingCheckbox.checked) {
      selected.clear();
      update();
      return;
    }
    loading = true;
    update('Loading matching Bundles…');
    let message;
    try {
      const response = await fetch(toolbar.dataset.matchesUrl);
      if (!response.ok) throw new Error(await response.text());
      selected = new Map((await response.json()).map(({ id, title }) => [id, title]));
    } catch (error) {
      message = error.message || 'Could not load matching Bundles.';
    } finally {
      loading = false;
      update(message);
    }
  });
  clearButton.addEventListener('click', () => {
    selected.clear();
    update();
    pageCheckbox.focus();
  });
  previewButton.addEventListener('click', () => {
    byId('bundleDeleteCount').textContent = `${selected.size} selected ${selected.size === 1 ? 'Bundle' : 'Bundles'}`;
    const titles = [...selected.values()].map((title) => {
      const li = document.createElement('li');
      li.textContent = title;
      return li;
    });
    byId('bundleDeleteRecords').replaceChildren(...titles);
    preview.showModal();
  });
  update();
})();
