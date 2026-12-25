(() => {
  const byId = (id) => document.getElementById(id);
  const toolbar = byId('catalogSelectionBar');
  if (!toolbar) return;

  const pageCheckbox = byId('catalogSelectPage');
  const matchingCheckbox = byId('catalogSelectMatching');
  const previewButton = byId('catalogBulkDelete');
  const clearButton = byId('catalogClearSelection');
  const preview = byId('bundleDeletePreview');
  const matchingRows = () => window.catalogTablePagination.allRows();
  const visibleRows = () => window.catalogTablePagination.visibleRows();
  const checkbox = (row) => row.querySelector('.catalog-select-record');
  const selectedRows = (rows) => rows.filter((row) => checkbox(row).checked);

  function updateCheckbox(control, rows) {
    const count = selectedRows(rows).length;
    control.disabled = rows.length === 0;
    control.checked = rows.length > 0 && count === rows.length;
    control.indeterminate = count > 0 && count < rows.length;
  }

  function sync() {
    const rows = matchingRows();
    const selectedCount = selectedRows(rows).length;
    for (const row of rows) {
      checkbox(row).disabled = false;
      row.classList.toggle('catalog-row-selected', checkbox(row).checked);
    }
    updateCheckbox(pageCheckbox, visibleRows());
    updateCheckbox(matchingCheckbox, rows);
    previewButton.disabled = clearButton.disabled = selectedCount === 0;
    byId('catalogBulkDeleteLabel').textContent = `Delete records (${selectedCount})`;
    byId('catalogSelectionSummary').textContent = `${selectedCount} selected across all pages`;
    toolbar.hidden = false;
  }

  function select(rows, checked) {
    rows.forEach((row) => {
      checkbox(row).checked = checked;
    });
    sync();
  }

  document.addEventListener('catalog:page-rendered', sync);
  document.addEventListener('change', (event) => {
    if (event.target === pageCheckbox) select(visibleRows(), pageCheckbox.checked);
    else if (event.target === matchingCheckbox) select(matchingRows(), matchingCheckbox.checked);
    else if (event.target.matches('.catalog-select-record')) sync();
  });
  clearButton.addEventListener('click', () => {
    select(matchingRows(), false);
    pageCheckbox.focus();
  });
  previewButton.addEventListener('click', () => {
    const selected = selectedRows(matchingRows());
    byId('bundleDeleteCount').textContent =
      `${selected.length} selected ${selected.length === 1 ? 'Bundle' : 'Bundles'}`;
    const titles = selected.map((row) => {
      const li = document.createElement('li');
      li.textContent = row.querySelector('.bundle-title-link').textContent.trim();
      return li;
    });
    byId('bundleDeleteRecords').replaceChildren(...titles);
    preview.showModal();
  });
})();
