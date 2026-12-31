(() => {
  const byId = (id) => document.getElementById(id);
  const toolbar = byId('catalogSelectionBar');
  if (!toolbar) return;

  const pageCheckbox = byId('catalogSelectPage');
  const matchingCheckbox = byId('catalogSelectMatching');
  const previewButton = byId('catalogBulkDelete');
  const clearButton = byId('catalogClearSelection');
  const preview = byId('bundleDeletePreview');
  const download = byId('downloadResultsBtn');
  const total = Number(toolbar.dataset.matched);
  const exportLimited = toolbar.dataset.exportLimited === 'true';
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
    title: row.querySelector('.bundle-title-link').textContent.trim().slice(0, 160),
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
    if (matchingCheckbox) {
      matchingCheckbox.disabled = loading;
      matchingCheckbox.checked = selected.size === total;
      matchingCheckbox.indeterminate = selected.size > 0 && selected.size < total;
    }
    const downloadDisabled = loading || (exportLimited && !selected.size);
    download.classList.toggle('disabled', downloadDisabled);
    download.setAttribute('aria-disabled', String(downloadDisabled));
    if (downloadDisabled || selected.size) download.removeAttribute('href');
    else download.href = toolbar.dataset.downloadUrl;
    if (selected.size) {
      download.setAttribute('role', 'button');
      download.tabIndex = downloadDisabled ? -1 : 0;
    } else {
      download.removeAttribute('role');
      download.removeAttribute('tabindex');
    }
    download.textContent = selected.size ? `Download selected (${selected.size})` :
      `Download results (${total}${exportLimited ? '+' : ''})`;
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
  matchingCheckbox?.addEventListener('change', async () => {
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
  download.addEventListener('click', async (event) => {
    if (!selected.size || loading) return;
    event.preventDefault();
    loading = true;
    update('Preparing Bundle download…');
    let message;
    try {
      const response = await fetch(toolbar.dataset.downloadUrl, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [...selected.keys()] }),
      });
      if (!response.ok) throw new Error(await response.text());
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = 'bundles-catalog.json';
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      message = error.message || 'Could not download the selected Bundles.';
    } finally {
      loading = false;
      update(message);
    }
  });
  download.addEventListener('keydown', (event) => {
    if (selected.size && !loading && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      download.click();
    }
  });
  clearButton.addEventListener('click', () => {
    selected.clear();
    update();
    pageCheckbox.focus();
  });
  if (preview) previewButton.addEventListener('click', () => {
    byId('bundleDeleteCount').textContent = `${selected.size} selected ${selected.size === 1 ? 'Bundle' : 'Bundles'}`;
    const titles = [...selected.values()].map((title) => {
      const li = document.createElement('li');
      li.textContent = title;
      return li;
    });
    byId('bundleDeleteRecords').replaceChildren(...titles);
    preview.showModal();
  });
  const modalElement = byId('catalogDeleteModal');
  if (modalElement) {
    const modal = window.bootstrap.Modal.getOrCreateInstance(modalElement);
    const confirm = byId('catalogDeleteConfirm');
    const status = byId('catalogBulkConfirmationStatus');
    const incoming = byId('catalogDeleteIncoming');
    let token;
    let confirmedIds = [];
    let opener;
    let previewVersion = 0;
    let deleting = false;

    async function request(action, body) {
      const response = await fetch(`/admin/bundles/deletion/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-SPLICE-CSRF': '1' },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(30000),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.message || 'The Bundle request could not be completed.');
      return data;
    }

    function announce(message) {
      status.textContent = message;
      status.hidden = !message;
    }

    async function openDeletion(ids, source) {
      if (!ids.length || deleting) return;
      const version = ++previewVersion;
      const presentation = window.catalogDeletePresentation;
      opener = source;
      token = undefined;
      confirm.disabled = true;
      incoming.hidden = true;
      byId('catalogDeleteHeading').textContent = ids.length === 1 ? 'Delete Bundle?' : `Delete ${ids.length} Bundles?`;
      byId('catalogDeleteButtonLabel').textContent = presentation.deleteLabel(ids.length);
      byId('catalogDeleteTitle').textContent = ids.length === 1 ? source.dataset.itemTitle || selected.get(ids[0]) || '' : '';
      presentation.renderRecords([]);
      announce('Checking selected Bundles and their relationships…');
      modal.show(source);
      try {
        const data = await request('preview', { ids });
        if (version !== previewVersion) return;
        if (!data.confirmationToken || data.records?.length !== ids.length ||
            !ids.every((id) => data.records.some((record) => record.id === id))) {
          throw new Error('The selection changed. Refresh before trying again.');
        }
        const title = presentation.renderRecords(ids, data.records);
        byId('catalogDeleteTitle').textContent = title || '';
        const list = byId('catalogDeleteIncomingList');
        list.replaceChildren(...data.incoming.map((row) => {
          const entry = document.createElement('li');
          entry.textContent = `${row.parentTitle} · Member ${row.position + 1} · ${row.targetPersistentID}`;
          return entry;
        }));
        list.hidden = data.incoming.length === 0;
        byId('catalogDeleteIncomingHeading').textContent = `Affected incoming memberships (${data.incomingCount})`;
        incoming.hidden = false;
        announce('');
        token = data.confirmationToken;
        confirmedIds = ids;
        confirm.disabled = false;
      } catch (error) {
        if (version === previewVersion) announce(error.message);
      }
    }

    previewButton.addEventListener('click', () => void openDeletion([...selected.keys()], previewButton));
    document.querySelectorAll('.catalog-row-delete').forEach((button) => {
      button.addEventListener('click', () => void openDeletion([Number(button.dataset.itemId)], button));
    });
    modalElement.addEventListener('hide.bs.modal', (event) => {
      if (deleting) event.preventDefault();
      else previewVersion++;
    });
    modalElement.addEventListener('hidden.bs.modal', () => {
      const toggle = opener?.closest('.dropdown')?.querySelector('.catalog-row-actions-toggle');
      (toggle || opener)?.focus();
    });

    confirm.addEventListener('click', async () => {
      if (deleting || !token) return;
      const confirmationToken = token;
      token = undefined;
      deleting = true;
      confirm.disabled = true;
      byId('catalogDeleteSpinner').hidden = false;
      announce('Deleting selected Bundles…');
      try {
        const { deleted } = await request('execute', { confirmationToken });
        if (deleted?.length !== confirmedIds.length || !confirmedIds.every((id) => deleted.includes(id))) {
          throw new Error('The deletion could not be confirmed. Refresh the catalog to check the current records.');
        }
        for (const id of deleted) selected.delete(id);
        update();
        location.reload();
      } catch (error) {
        announce(error.message || 'The deletion could not be confirmed. Refresh the catalog before trying again.');
      } finally {
        deleting = false;
        byId('catalogDeleteSpinner').hidden = true;
      }
    });
  }
  update();
})();
