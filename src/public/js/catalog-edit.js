(() => {
  const form = document.getElementById('catalogEditForm');
  if (!form) return;
  const toolsEditor = form.dataset.catalog === 'tools';
  const datasetEditor = form.dataset.catalog === 'datasets';
  const localOnlyEditor = toolsEditor || datasetEditor;
  const requiresSearchSync = !localOnlyEditor;
  const fields = document.getElementById('catalogEditFields');
  const save = document.getElementById('catalogEditSave');
  const retry = document.getElementById('catalogEditRetry');
  const cancel = document.getElementById('catalogEditCancel');
  const feedback = document.getElementById('catalogEditFeedback');
  const returnLink = document.getElementById('catalogEditReturn');
  const lists = [...form.querySelectorAll('[data-list-field]')];
  const scalars = [...fields.querySelectorAll('[name]')];
  const recordID = new URL(form.action).pathname.match(
    datasetEditor
      ? /^\/datasetcatalog\/item\/(\d+)\/update$/
      : toolsEditor
        ? /^\/toolcatalog\/item\/(\d+)\/update$/
        : /^\/catalog\/item\/(\d+)\/update$/,
  )?.[1];
  let busy = false;
  let deleted = false;
  let requiresReload = false;
  let pendingSync = false;
  let skipUnload = false;
  let returnTimer;

  // The server has already validated this URL; also restrict client navigation.
  const destination = new URL(cancel.href);
  const returnTo =
    destination.origin === location.origin &&
    (datasetEditor
      ? /^\/datasetcatalog(?:\/item\/[1-9]\d*)?\/?$/
      : toolsEditor
        ? /^\/toolcatalog(?:\/item\/[1-9]\d*)?\/?$/
        : /^\/(?:catalog\/?|search\/?|catalog\/item\/\d+\/?)$/
    ).test(destination.pathname)
      ? destination.pathname + destination.search + destination.hash
      : datasetEditor
        ? '/datasetcatalog'
        : toolsEditor
          ? '/toolcatalog'
          : '/catalog';
  cancel.href = returnLink.href = returnTo;

  function values() {
    const result = Object.fromEntries(scalars.map((input) => [input.name, input.value]));
    lists.forEach((list) => {
      result[list.dataset.listField] = [...list.querySelectorAll('[data-value]')].map((tag) => tag.dataset.value);
    });
    return result;
  }
  let savedValues = values();
  const equal = (left, right) => JSON.stringify(left) === JSON.stringify(right);
  const dirty = () =>
    !deleted &&
    (!equal(values(), savedValues) || lists.some((list) => list.querySelector('[data-tag-input]').value !== ''));

  function status(kind, heading, message) {
    feedback.hidden = false;
    feedback.className = `alert alert-${kind}`;
    feedback.setAttribute('role', kind === 'danger' ? 'alert' : 'status');
    feedback.setAttribute('aria-live', kind === 'danger' ? 'assertive' : 'polite');
    document.getElementById('catalogEditFeedbackHeading').textContent = heading;
    document.getElementById('catalogEditFeedbackMessage').textContent = message;
  }
  function fieldError(name, message) {
    const input = document.getElementById(`edit-${name}`);
    const output = form.querySelector(`[data-field-error="${name}"]`);
    if (!input || !output) return;
    input.classList.add('is-invalid');
    input.setAttribute('aria-invalid', 'true');
    output.textContent = message;
  }
  function clearErrors() {
    form.querySelectorAll('[data-field-error]').forEach((output) => {
      output.textContent = '';
    });
    fields.querySelectorAll('.is-invalid').forEach((input) => {
      input.classList.remove('is-invalid');
      input.removeAttribute('aria-invalid');
    });
  }
  function setBusy(value, syncing = false) {
    busy = value;
    fields.disabled = value || deleted || requiresReload;
    save.disabled = value || deleted || requiresReload;
    if (retry) retry.disabled = value || deleted;
    save.textContent = value ? (syncing ? 'Synchronizing…' : 'Saving…') : 'Save Changes';
    form.setAttribute('aria-busy', String(value));
  }

  function tagNode(value) {
    const tag = document.createElement('li');
    tag.className = 'badge bg-primary bg-opacity-10 text-primary border catalog-edit-tag';
    tag.dataset.value = value;
    const text = document.createElement('span');
    text.dataset.tagText = '';
    text.textContent = value;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'btn-close ms-2';
    remove.setAttribute('aria-label', `Remove ${value}`);
    tag.append(text, remove);
    return tag;
  }
  function addTag(list) {
    const input = list.querySelector('[data-tag-input]');
    const value = input.value.trim();
    if (!value || value.includes(',')) {
      fieldError(
        list.dataset.listField,
        value ? 'Add one value at a time. Individual values cannot contain commas.' : 'Enter a value before adding it.',
      );
      input.focus();
      return false;
    }
    list.querySelector('[data-tags]').append(tagNode(value));
    input.value = '';
    input.focus();
    return true;
  }
  lists.forEach((list) => {
    const input = list.querySelector('[data-tag-input]');
    list.querySelector('[data-add-tag]').addEventListener('click', () => addTag(list));
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        if (!event.isComposing) addTag(list);
      }
    });
    list.addEventListener('click', (event) => {
      const remove = event.target.closest('[data-value] button');
      if (!remove) return;
      const tag = remove.closest('[data-value]');
      const next = tag.nextElementSibling?.querySelector('button');
      tag.remove();
      (next || input).focus();
    });
  });

  // Only normalize submitted fields: untouched legacy values remain untouched.
  function markSaved(payload) {
    Object.entries(payload).forEach(([name, value]) => {
      if (Array.isArray(value)) {
        const list = lists.find((entry) => entry.dataset.listField === name);
        list.querySelector('[data-tags]').replaceChildren(...value.map((entry) => tagNode(entry.trim())));
      } else {
        scalars.find((input) => input.name === name).value = datasetEditor ? value : value.trim();
      }
    });
    savedValues = values();
  }
  function confirmedSuccess() {
    pendingSync = false;
    if (retry) retry.hidden = true;
    returnLink.hidden = false;
    status(
      'success',
      'Changes saved',
      dirty()
        ? 'Search synchronization is confirmed. Your additional edits have not been saved.'
        : localOnlyEditor
          ? 'Changes saved. Returning to your previous page…'
          : 'The database and search index are updated. Returning to your previous page…',
    );
    if (!dirty()) {
      returnTimer = setTimeout(() => {
        if (!busy && !dirty()) location.assign(returnTo);
      }, 1200);
    }
  }

  async function submit(syncOnly = false) {
    if (busy || deleted || requiresReload) return;
    clearTimeout(returnTimer);
    clearErrors();
    if (!syncOnly) {
      for (const list of lists) {
        if (list.querySelector('[data-tag-input]').value !== '' && !addTag(list)) return;
      }
    }
    const current = values();
    const payload = syncOnly
      ? {}
      : Object.fromEntries(Object.entries(current).filter(([name, value]) => !equal(value, savedValues[name])));
    setBusy(true, syncOnly);
    returnLink.hidden = true;
    try {
      const response = await fetch(form.action, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-SPLICE-CSRF': '1' },
        body: JSON.stringify(payload),
      });
      const result = await response.json().catch(() => null);
      if (result?.saved && String(result.id) !== recordID) throw new Error('Mismatched record response');
      if (response.status === 409 && result?.saved && result.deleted) {
        deleted = true;
        pendingSync = false;
        if (retry) retry.hidden = true;
        returnLink.hidden = false;
        status(
          'warning',
          'This record was deleted',
          'Another request deleted this record after the update. It has not been recreated. Return to the catalog.',
        );
      } else if (
        response.ok &&
        result?.success === true &&
        result.saved === true &&
        (!requiresSearchSync || result.searchSynced === true)
      ) {
        if (!syncOnly) markSaved(payload);
        confirmedSuccess();
      } else if (
        requiresSearchSync &&
        response.status === 502 &&
        result?.saved === true &&
        result.searchSynced === false
      ) {
        if (!syncOnly) markSaved(payload);
        pendingSync = true;
        if (retry) retry.hidden = false;
        returnLink.hidden = false;
        status(
          'warning',
          'Saved — search synchronization needs attention',
          'Your database changes were saved successfully. Search results may not reflect them yet. Retry Search Sync to synchronize the current saved record.',
        );
      } else {
        if (localOnlyEditor && ![400, 401, 403, 422].includes(response.status)) {
          deleted = response.status === 404;
          requiresReload = true;
          returnLink.hidden = false;
        }
        const message =
          response.status === 401
            ? 'Sign in as an administrator before saving.'
            : response.status === 403
              ? 'Saving was not authorized. Reload the editor and sign in as an administrator.'
              : result?.message || 'Unable to confirm this update. Your entered values have been kept.';
        status(
          'danger',
          localOnlyEditor && requiresReload
            ? 'Update could not be confirmed'
            : syncOnly
              ? 'Search synchronization not confirmed'
              : 'Changes were not saved',
          message,
        );
        // Read only known fields, never use an untrusted error key as a selector.
        [...scalars.map((input) => input.name), ...lists.map((list) => list.dataset.listField)].forEach((name) => {
          const errors = result?.errors?.[name];
          if (Array.isArray(errors)) fieldError(name, errors.filter((error) => typeof error === 'string').join(' '));
        });
        if (retry) retry.hidden = !pendingSync;
      }
    } catch {
      if (localOnlyEditor) {
        requiresReload = true;
        returnLink.hidden = false;
      }
      status(
        'danger',
        syncOnly ? 'Search synchronization not confirmed' : 'Update could not be confirmed',
        'Check your connection. Your entered values have been kept. Refresh the record before retrying if the save outcome is uncertain.',
      );
      if (retry) retry.hidden = !pendingSync;
    } finally {
      setBusy(false);
      (fields.querySelector('.is-invalid') || feedback).focus();
    }
  }
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    submit();
  });
  retry?.addEventListener('click', () => submit(true));
  fields.addEventListener('input', () => clearTimeout(returnTimer));

  function confirmLeaving() {
    return (
      (!busy && !dirty()) ||
      window.confirm(
        busy
          ? 'An update is still in progress. Leaving may hide its result. Leave this page?'
          : 'You have unsaved changes. Leave without saving them?',
      )
    );
  }
  function permitNavigation(event) {
    if (!confirmLeaving()) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    skipUnload = true;
    setTimeout(() => {
      skipUnload = false;
    }, 0);
  }
  document.addEventListener(
    'click',
    (event) => {
      const anchor = event.target.closest('a[href]');
      if (
        !anchor ||
        event.button !== 0 ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.altKey ||
        anchor.hasAttribute('download') ||
        (anchor.target && anchor.target !== '_self')
      )
        return;
      const url = new URL(anchor.href);
      if (url.origin === location.origin && url.pathname === location.pathname && url.search === location.search)
        return;
      permitNavigation(event);
    },
    true,
  );
  document.addEventListener(
    'submit',
    (event) => {
      if (event.target !== form) permitNavigation(event);
    },
    true,
  );
  window.addEventListener('beforeunload', (event) => {
    if (!skipUnload && (busy || dirty())) {
      event.preventDefault();
      event.returnValue = '';
    }
  });
  setBusy(false);
})();
