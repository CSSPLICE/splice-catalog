/* Shared administration for the paginated Tools and Dataset tables. No SLC search state. */
document.addEventListener('DOMContentLoaded', () => {
  const configElement = document.getElementById('catalogAdminConfig');
  if (!configElement || !window.bootstrap) return;
  const config = JSON.parse(configElement.textContent);
  const byId = (id) => document.getElementById(id);
  const modalElement = byId('catalogDeleteModal');
  const modal = new bootstrap.Modal(modalElement);
  const confirm = byId('catalogDeleteConfirm');
  const bulk = byId('catalogBulkDelete');
  const acknowledgement = byId('catalogBulkAcknowledgementInput');
  const selected = new Set();
  let revision = 0;
  let pending = null;
  let opener = null;
  let modalOpen = false;
  let submitting = false;
  let refreshing = false;
  let requiresRefresh = false;
  let expiryTimer;
  let previewAbort;

  const numericId = (value) =>
    /^\d+$/.test(String(value)) && Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;
  const pagination = window.catalogTablePagination;
  const allRows = () => pagination.allRows();
  const checkboxes = () =>
    pagination.visibleRows().flatMap((row) => [...row.querySelectorAll('.catalog-select-record')]);
  const sameIds = (left, right) =>
    Array.isArray(left) &&
    left.length === right.length &&
    new Set(left).size === left.length &&
    left.every((id) => Number.isSafeInteger(id) && right.includes(id));
  const frozen = () => modalOpen || submitting || refreshing || requiresRefresh;

  function restoreFocus() {
    // The delete button is disabled when the refreshed selection is empty.
    // The scroll region remains focusable even when its last row was deleted.
    const target = opener?.isConnected && !opener.disabled ? opener : document.querySelector('.catalog-table-scroll');
    target?.focus();
  }

  function sync() {
    const rows = checkboxes();
    const all = byId('catalogSelectPage');
    const pageSelected = rows.filter((input) => selected.has(numericId(input.dataset.recordId))).length;
    all.checked = rows.length > 0 && pageSelected === rows.length;
    all.indeterminate = pageSelected > 0 && pageSelected < rows.length;
    const matching = byId('catalogSelectMatching');
    const total = allRows().length;
    matching.checked = total > 0 && selected.size === total;
    matching.indeterminate = selected.size > 0 && selected.size < total;
    matching.disabled = frozen() || !total;
    byId('catalogMatchingCount').textContent = total;
    pagination.setBlocked(frozen());
    all.disabled = frozen() || !rows.length;
    rows.forEach((input) => {
      input.checked = selected.has(numericId(input.dataset.recordId));
      input.disabled = frozen() || numericId(input.dataset.recordId) === null;
      input.closest('tr').classList.toggle('catalog-row-selected', input.checked);
    });
    document.querySelectorAll('.catalog-row-delete').forEach((button) => {
      button.disabled = frozen();
    });
    bulk.disabled = frozen() || !selected.size;
    byId('catalogBulkDeleteLabel').textContent = `Delete records (${selected.size})`;
    byId('catalogSelectionBar').hidden = !selected.size;
    byId('catalogSelectionSummary').textContent =
      `${selected.size} record${selected.size === 1 ? '' : 's'} selected for deletion.`;
    byId('catalogClearSelection').disabled = frozen();
    byId('catalogDeleteSpinner').hidden = !submitting;
    modalElement.querySelectorAll('[data-bs-dismiss="modal"]').forEach((button) => {
      button.disabled = submitting;
    });
    acknowledgement.disabled = submitting;
    confirm.disabled =
      submitting ||
      !pending ||
      (pending.kind === 'bulk' &&
        (!pending.plan ||
          Date.parse(pending.plan.expiresAt) <= Date.now() ||
          (pending.plan.requiredAcknowledgement !== null &&
            acknowledgement.value !== pending.plan.requiredAcknowledgement)));
  }

  function invalidate() {
    revision++;
    clearTimeout(expiryTimer);
    previewAbort?.abort();
    pending = null;
    if (modalOpen && !submitting) modal.hide();
  }

  function feedback(success, heading, message) {
    const toast = byId('catalogDeleteToast');
    toast.setAttribute('role', success ? 'status' : 'alert');
    toast.setAttribute('aria-live', success ? 'polite' : 'assertive');
    toast.classList.toggle('border-primary', success);
    toast.classList.toggle('border-danger', !success);
    byId('catalogDeleteFeedbackHeading').textContent = heading;
    byId('catalogDeleteFeedbackMessage').textContent = message;
    bootstrap.Toast.getOrCreateInstance(toast, { autohide: false }).show();
  }

  async function post(endpoint, body, signal) {
    const response = await fetch(endpoint, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      signal,
      headers: { 'Content-Type': 'application/json', 'X-SPLICE-CSRF': '1' },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    return { response, data };
  }

  // Read current, server-rendered records after every mutation outcome. Never
  // replay a POST to recover from a lost response or a confirmation conflict.
  async function refresh() {
    if (refreshing) return;
    refreshing = true;
    requiresRefresh = true;
    selected.clear();
    invalidate();
    sync();
    try {
      const response = await fetch(config.refreshURL, {
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
      });
      if (!response.ok) throw new Error('Refresh failed');
      const documentState = new DOMParser().parseFromString(await response.text(), 'text/html');
      const table = documentState.querySelector('.catalog-table-scroll table');
      const nextConfig = documentState.getElementById('catalogAdminConfig');
      if (!table || !nextConfig || JSON.parse(nextConfig.textContent).catalog !== config.catalog)
        throw new Error('Catalog unavailable');
      pagination.replaceTable(document.importNode(table, true));
      requiresRefresh = false;
      byId('catalogBulkRefreshSection').hidden = true;
    } catch {
      byId('catalogBulkRefreshSection').hidden = false;
      feedback(
        false,
        'Catalog refresh required',
        'Current records could not be loaded. Refresh catalog results before attempting another deletion. No deletion will be retried automatically.',
      );
    } finally {
      refreshing = false;
      sync();
      if (!modalOpen) restoreFocus();
    }
  }

  function open(button, kind) {
    if (frozen()) return null;
    opener = button.classList.contains('catalog-row-delete')
      ? button.closest('tr').querySelector('.catalog-row-actions-toggle')
      : button;
    modalOpen = true;
    acknowledgement.value = '';
    byId('catalogBulkAcknowledgement').hidden = true;
    byId('catalogBulkConfirmationStatus').textContent = '';
    byId('catalogBulkConfirmationStatus').hidden = kind !== 'bulk';
    byId('catalogBulkDetails').hidden = kind !== 'bulk';
    byId('catalogDeletePlatform').hidden = true;
    byId('catalogDeleteHeading').textContent = kind === 'bulk' ? 'Delete catalog records?' : 'Delete catalog record?';
    pending = {
      kind,
      revision,
      ids: kind === 'bulk' ? [...selected].sort((a, b) => a - b) : [numericId(button.dataset.itemId)],
    };
    byId('catalogDeleteButtonLabel').textContent = window.catalogDeletePresentation.deleteLabel(pending.ids.length);
    byId('catalogDeleteTitle').textContent = kind === 'bulk' ? config.displayName : button.dataset.itemTitle;
    const name = window.catalogDeletePresentation.renderRecords(kind === 'bulk' ? [] : pending.ids, [
      { id: button.dataset.itemId, title: button.dataset.itemName ?? button.dataset.itemTitle },
    ]);
    if (kind === 'individual') byId('catalogDeleteTitle').textContent = name || `ID: ${pending.ids[0]}`;
    byId('catalogBulkScopeSummary').textContent = 'Verifying selected records…';
    byId('catalogBulkCriteria').textContent = '';
    sync();
    modal.show();
    return pending;
  }

  function validPlan(plan, request) {
    return (
      plan?.success === true &&
      plan.catalog === config.displayName &&
      plan.scope === 'selected' &&
      plan.canExecute === true &&
      plan.count === request.ids.length &&
      plan.count > 0 &&
      sameIds(plan.ids, request.ids) &&
      typeof plan.confirmationToken === 'string' &&
      /^[\w-]{43}$/.test(plan.confirmationToken) &&
      typeof plan.expiresAt === 'string' &&
      Date.parse(plan.expiresAt) > Date.now() &&
      (plan.requiredAcknowledgement === null || plan.requiredAcknowledgement === config.requiredAcknowledgement)
    );
  }

  bulk.addEventListener('click', async () => {
    if (!selected.size) return;
    const request = open(bulk, 'bulk');
    if (!request) return;
    previewAbort = new AbortController();
    try {
      const { response, data } = await post(
        config.previewEndpoint,
        { scope: 'selected', ids: request.ids },
        previewAbort.signal,
      );
      if (pending !== request || revision !== request.revision) return;
      if (!response.ok || !validPlan(data, request))
        throw new Error(
          response.ok
            ? 'The confirmation was inconsistent or expired. Create a new preview.'
            : typeof data.message === 'string'
              ? data.message
              : 'The selection could not be verified. Create a new preview.',
        );
      request.plan = data;
      byId('catalogBulkScopeSummary').textContent =
        `${data.count} record${data.count === 1 ? '' : 's'} selected for deletion from ${data.catalog}.`;
      const name = window.catalogDeletePresentation.renderRecords(
        data.ids,
        allRows()
          .flatMap((row) => [...row.querySelectorAll('.catalog-row-delete')])
          .map((button) => ({
            id: button.dataset.itemId,
            title: button.dataset.itemName ?? button.dataset.itemTitle,
          })),
      );
      if (name) byId('catalogDeleteTitle').textContent = name;
      byId('catalogDeleteButtonLabel').textContent = window.catalogDeletePresentation.deleteLabel(data.count);
      byId('catalogBulkAcknowledgement').hidden = data.requiredAcknowledgement === null;
      byId('catalogBulkAcknowledgement').querySelector('strong').textContent = data.requiredAcknowledgement || '';
      byId('catalogBulkConfirmationStatus').textContent = 'Selection verified.';
      expiryTimer = setTimeout(
        () => {
          if (pending !== request || submitting) return;
          request.plan = null;
          byId('catalogBulkConfirmationStatus').textContent = 'Confirmation expired. Cancel and create a new preview.';
          sync();
        },
        Math.max(0, Date.parse(data.expiresAt) - Date.now()),
      );
      sync();
    } catch (error) {
      if (pending !== request || error.name === 'AbortError') return;
      request.plan = null;
      byId('catalogBulkScopeSummary').textContent = 'Deletion preview unavailable.';
      byId('catalogBulkConfirmationStatus').textContent = error.message;
      sync();
    }
  });

  document.addEventListener('change', (event) => {
    const input = event.target;
    if (!input.matches('.catalog-select-record, #catalogSelectPage, #catalogSelectMatching')) return;
    if (submitting || refreshing || requiresRefresh) {
      sync();
      return;
    }
    // Native controls are disabled during confirmation. Also invalidate a
    // programmatically changed selection so a delayed preview cannot be reused.
    invalidate();
    if (input.id === 'catalogSelectPage' || input.id === 'catalogSelectMatching') {
      const inputs =
        input.id === 'catalogSelectPage'
          ? checkboxes()
          : allRows().flatMap((row) => [...row.querySelectorAll('.catalog-select-record')]);
      inputs.forEach((row) => {
        const id = numericId(row.dataset.recordId);
        if (id !== null) {
          if (input.checked) selected.add(id);
          else selected.delete(id);
        }
      });
    } else {
      const id = numericId(input.dataset.recordId);
      if (id !== null) {
        if (input.checked) selected.add(id);
        else selected.delete(id);
      }
    }
    sync();
  });
  byId('catalogClearSelection').addEventListener('click', () => {
    if (frozen()) return;
    selected.clear();
    invalidate();
    sync();
  });
  document.addEventListener('click', (event) => {
    const button = event.target.closest('.catalog-row-delete');
    if (button && numericId(button.dataset.itemId) !== null) open(button, 'individual');
  });
  acknowledgement.addEventListener('input', sync);
  byId('catalogBulkRefresh').addEventListener('click', refresh);
  modalElement.addEventListener('shown.bs.modal', () => {
    // Bootstrap ignores hide() during its opening transition. Complete any
    // invalidation that arrived while the dialog was still opening.
    if (!pending) modal.hide();
    else byId('catalogDeleteCancel').focus();
  });
  modalElement.addEventListener('hide.bs.modal', (event) => {
    if (submitting) event.preventDefault();
  });
  modalElement.addEventListener('hidden.bs.modal', () => {
    modalOpen = false;
    invalidate();
    sync();
    restoreFocus();
  });
  confirm.addEventListener('click', async () => {
    const request = pending;
    if (confirm.disabled || submitting || !request || request.revision !== revision) return;
    if (request.kind === 'bulk' && !validPlan(request.plan, request)) {
      sync();
      return;
    }
    submitting = true;
    sync();
    clearTimeout(expiryTimer);
    let success = false;
    let message =
      'Deletion could not be confirmed. Current records will be refreshed. The request will not be retried automatically.';
    try {
      const { response, data } =
        request.kind === 'bulk'
          ? await post(config.executeEndpoint, {
              confirmationToken: request.plan.confirmationToken,
              ...(request.plan.requiredAcknowledgement !== null ? { acknowledgement: acknowledgement.value } : {}),
            })
          : await post(config.individualEndpoint + encodeURIComponent(request.ids[0]), {});
      success =
        response.ok &&
        data.success === true &&
        data.deleted === true &&
        (request.kind === 'bulk'
          ? data.catalog === config.displayName && data.count === request.ids.length && sameIds(data.ids, request.ids)
          : data.id === request.ids[0]);
      if (success)
        message =
          request.kind === 'bulk'
            ? `Deleted ${data.count} records from ${data.catalog}.`
            : 'The record was deleted from the catalog.';
      else if (typeof data.message === 'string') message = data.message;
      if (response.status === 409 && request.kind === 'bulk')
        message += ' Create a fresh preview before another deletion.';
    } catch {
      /* The outcome is uncertain: read authoritative state, never retry the mutation. */
    } finally {
      submitting = false;
      pending = null;
      modal.hide();
      feedback(
        success,
        success
          ? request.kind === 'bulk'
            ? 'Records deleted successfully'
            : 'Record deleted successfully'
          : 'Deletion could not be confirmed',
        message,
      );
      await refresh();
    }
  });
  document.addEventListener('catalog:page-rendered', sync);
  sync();
});
