window.currentItems = [];

document.addEventListener('DOMContentLoaded', function () {
  const catalogData = JSON.parse(document.getElementById('catalogData').textContent);
  let allItems = Array.isArray(catalogData.items) ? catalogData.items : [];
  window.allItems = allItems;
  window.filterSections = Array.isArray(catalogData.filterSections) ? catalogData.filterSections : [];
  const initialFilterParams = new URLSearchParams(window.location.search);
  let activeKeyword = null;

  function parseKeywords(raw) {
    if (!raw) return [];
    if (Array.isArray(raw))
      return raw
        .map(String)
        .map((s) => s.trim())
        .filter(Boolean);

    const s = String(raw).trim();
    if (!s) return [];

    if (s.startsWith('[') && s.endsWith(']')) {
      try {
        const arr = JSON.parse(s);
        if (Array.isArray(arr)) {
          return arr
            .map(String)
            .map((x) => x.trim())
            .filter(Boolean);
        }
      } catch {
        // Legacy comma/semicolon-separated keyword strings are handled below.
      }
    }

    return s
      .split(/[;,]/)
      .map((x) => x.trim())
      .filter(Boolean);
  }

  function parseFieldValues(raw) {
    if (!raw) return [];
    if (Array.isArray(raw))
      return raw
        .map(String)
        .map((s) => s.trim())
        .filter(Boolean);

    return String(raw)
      .split(/[;,]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  function getSelectedFilterValues() {
    return (window.filterSections || []).reduce((acc, section) => {
      const options = Array.from(document.querySelectorAll(`[data-filter-option="${section.key}"]`));
      const initial = catalogData.selectedFilters?.[section.key] || initialFilterParams.getAll(section.key);
      // Keep URL criteria that have no rendered option, including keywords while their tree loads.
      // An unchecked rendered option is intentionally removed from the criteria.
      acc[section.key] = [
        ...new Set([
          ...options.filter((cb) => cb.checked).map((cb) => cb.value),
          ...initial.filter((value) => !options.some((cb) => cb.value === value)),
        ]),
      ];
      return acc;
    }, {});
  }

  function setFilterSectionExpanded(key, isExpanded) {
    const toggle = document.querySelector(`[data-filter-toggle="${key}"]`);
    const optionsContainer = document.querySelector(`[data-filter-options="${key}"]`);

    if (toggle) {
      toggle.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');
    }
    if (optionsContainer) {
      optionsContainer.style.display = isExpanded ? '' : 'none';
    }
  }

  function renderOntologyNodes(nodes, selectedValues) {
    const list = document.createElement('ul');
    list.className = 'ontology-filter-list';

    nodes.forEach((node) => {
      const item = document.createElement('li');
      item.className = 'ontology-filter-node';

      const row = document.createElement('div');
      row.className = 'ontology-filter-row';

      const children = node.children || [];
      const expandButton = document.createElement('button');
      expandButton.type = 'button';
      expandButton.className = 'ontology-filter-expand';
      expandButton.textContent = children.length > 0 ? '>' : '';
      expandButton.setAttribute('aria-label', children.length > 0 ? `Expand ${node.label}` : '');
      expandButton.disabled = children.length === 0;
      if (children.length === 0) {
        expandButton.setAttribute('aria-hidden', 'true');
      }

      const label = document.createElement('label');
      label.className = 'ontology-filter-label';

      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.className = 'filter-option-input ontology-filter-checkbox';
      checkbox.dataset.filterOption = 'keywords';
      checkbox.name = 'keywords';
      checkbox.value = node.label;
      checkbox.checked = selectedValues.has(node.label);

      label.appendChild(checkbox);
      label.appendChild(document.createTextNode(node.label));
      row.appendChild(expandButton);
      row.appendChild(label);
      item.appendChild(row);

      if (children.length > 0) {
        const childWrapper = document.createElement('div');
        childWrapper.className = 'ontology-filter-children';
        childWrapper.hidden = true;
        childWrapper.appendChild(renderOntologyNodes(children, selectedValues));
        item.appendChild(childWrapper);

        expandButton.addEventListener('click', function () {
          const isExpanded = !childWrapper.hidden;
          childWrapper.hidden = isExpanded;
          expandButton.textContent = isExpanded ? '>' : 'v';
          expandButton.setAttribute('aria-label', `${isExpanded ? 'Expand' : 'Collapse'} ${node.label}`);
        });
      }

      list.appendChild(item);
    });

    return list;
  }

  async function initOntologyFilters() {
    const treeContainers = Array.from(document.querySelectorAll('[data-ontology-tree="keywords"]'));
    if (treeContainers.length === 0) return;

    try {
      const response = await fetch('/ontology/tree');
      if (!response.ok) throw new Error('Unable to load ontology tree');

      const data = await response.json();
      const tree = data.tree || [];

      treeContainers.forEach((container) => {
        const selectedValues = new Set(JSON.parse(container.dataset.selectedValues || '[]'));

        container.replaceChildren();
        container.appendChild(renderOntologyNodes(tree, selectedValues));
      });

      updateResults(true);
    } catch (error) {
      console.error('Error loading ontology tree:', error);
      treeContainers.forEach((container) => {
        const message = document.createElement('div');
        message.className = 'ontology-filter-loading';
        message.textContent = 'Unable to load keywords.';
        container.replaceChildren(message);
      });
    }
  }

  let currentItems = [...allItems];
  window.currentItems = [...currentItems];
  let searchResults = [...allItems];

  const form = document.getElementById('filterForm');
  const filterDrawer = document.getElementById('catalogFilterDrawer');
  const activeFilterChips = document.getElementById('catalogActiveFilters');
  let filterResultsLoading = true;
  let filterResultsError = false;

  function syncFilterPresentation() {
    const selected = getSelectedFilterValues();
    const filters = (window.filterSections || []).flatMap((section) =>
      (selected[section.key] || []).map((value) => ({ key: section.key, label: section.label, value })),
    );
    if (activeKeyword) filters.push({ key: 'keyword', label: 'Keyword', value: activeKeyword });
    document.getElementById('catalogFiltersLabel').textContent =
      `Filters${filters.length ? ` (${filters.length})` : ''}`;
    activeFilterChips.replaceChildren();
    filters.forEach(({ key, label, value }) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'catalog-active-filter';
      chip.dataset.filterKey = key;
      chip.dataset.filterValue = value;
      chip.setAttribute('aria-label', `Remove ${label}: ${value}`);
      chip.append(document.createTextNode(`${label}: ${value}`));
      const remove = document.createElement('span');
      remove.textContent = '×';
      remove.setAttribute('aria-hidden', 'true');
      chip.append(remove);
      activeFilterChips.append(chip);
    });
    activeFilterChips.hidden = filters.length === 0;
    document.getElementById('catalogClearFilters').disabled = filters.length === 0;
    form.querySelectorAll('[data-ontology-tree]').forEach((tree) => {
      tree.dataset.selectedValues = JSON.stringify(selected[tree.dataset.ontologyTree] || []);
    });
    const show = document.getElementById('catalogShowResults');
    show.disabled = filterResultsLoading || filterResultsError;
    show.textContent = filterResultsLoading
      ? 'Loading results…'
      : filterResultsError
        ? 'Results unavailable'
        : `Show ${currentItems.length} results`;
  }

  function removeFilter(key, value) {
    if (key === 'keyword') activeKeyword = null;
    else {
      const selected = getSelectedFilterValues();
      catalogData.selectedFilters = { ...selected, [key]: selected[key].filter((entry) => entry !== value) };
      form.querySelectorAll('[data-filter-option]').forEach((checkbox) => {
        if (checkbox.dataset.filterOption === key && checkbox.value === value) checkbox.checked = false;
      });
    }
  }

  activeFilterChips.addEventListener('click', (event) => {
    const chip = event.target.closest('.catalog-active-filter');
    if (!chip) return;
    removeFilter(chip.dataset.filterKey, chip.dataset.filterValue);
    // The removed button no longer exists after repainting the active chips.
    document.getElementById('catalogFiltersToggle').focus();
    void updateResults();
  });
  document.getElementById('catalogClearFilters').addEventListener('click', () => {
    catalogData.selectedFilters = Object.fromEntries((window.filterSections || []).map(({ key }) => [key, []]));
    form.querySelectorAll('[data-filter-option]').forEach((checkbox) => {
      checkbox.checked = false;
    });
    activeKeyword = null;
    void updateResults();
  });
  filterDrawer.addEventListener('show.bs.offcanvas', () => {
    positionFilterDrawer();
    document.getElementById('catalogFiltersToggle').setAttribute('aria-expanded', 'true');
  });
  filterDrawer.addEventListener('hide.bs.offcanvas', () => {
    document.getElementById('catalogFiltersToggle').setAttribute('aria-expanded', 'false');
  });
  function positionFilterDrawer() {
    const headerBottom = document.querySelector('.site-header')?.getBoundingClientRect().bottom || 0;
    document.body.style.setProperty('--catalog-drawer-top', `${Math.max(0, headerBottom)}px`);
  }
  window.addEventListener('resize', positionFilterDrawer);
  const tableBody = document.querySelector('.table-group-divider');
  const rowActionsTemplate = document.getElementById('catalogRowActionsTemplate');
  const paginationContainer = document.querySelector('.pagination');
  const deleteModalElement = document.getElementById('catalogDeleteModal');
  const deleteModal = deleteModalElement && window.bootstrap ? new bootstrap.Modal(deleteModalElement) : null;
  const deleteConfirmButton = document.getElementById('catalogDeleteConfirm');
  const deletedRecordIds = new Set();
  let deletionInProgress = false;
  let pendingDeletion = null;
  let deleteOpener = null;
  let deletionFeedback = null;
  const bulkEnabled = Boolean(document.getElementById('catalogBulkDelete'));
  const selectedRecordIds = new Set();
  let searchLoading = true;
  let previewLoading = false;
  let recoveryLoading = false;
  let refreshingCatalog = false;
  let requiresRefresh = false;
  let scopeComplete = false;
  let scopeExplanation = 'Loading matching records…';
  let acceptedCriteria = null;
  let acceptedCriteriaKey = '';
  let observedCriteriaKey = '';
  let selectionRevision = 0;
  let previewRevision = 0;
  let previewAbort = null;
  let cachedPreview = null;
  let matchingVerification = null;
  let confirmationTimer = null;
  let verificationTimer = null;
  let searchRecovery = null;

  function numericRecordId(value) {
    if (!/^\d+$/.test(String(value))) return null;
    const id = Number(value);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  }

  function recordIds(items) {
    return [...new Set(items.map((item) => numericRecordId(item.id)).filter((id) => id !== null))];
  }

  function sameIds(left, right) {
    const set = new Set(left);
    return set.size === right.length && right.every((id) => set.has(id));
  }

  function currentCriteria() {
    return {
      query: searchInput.value,
      ...Object.fromEntries(Object.entries(getSelectedFilterValues()).filter(([, values]) => values.length)),
      ...(activeKeyword ? { keyword: activeKeyword } : {}),
    };
  }

  function criteriaKey() {
    return JSON.stringify(currentCriteria());
  }

  function matchingCriteria() {
    if (!acceptedCriteria) return currentCriteria();
    return {
      query: acceptedCriteria.query,
      ...Object.fromEntries(Object.entries(acceptedCriteria.selectedFilters).filter(([, values]) => values.length)),
      ...(acceptedCriteria.keyword ? { keyword: acceptedCriteria.keyword } : {}),
    };
  }

  function busy() {
    return (
      searchLoading ||
      previewLoading ||
      deletionInProgress ||
      recoveryLoading ||
      refreshingCatalog ||
      requiresRefresh ||
      Boolean(searchRecovery)
    );
  }

  function matchingIds() {
    const ids = recordIds(currentItems);
    if (acceptedCriteriaKey !== criteriaKey()) return null;
    if (scopeComplete) return ids;
    return matchingVerification &&
      matchingVerification.expiresAt > Date.now() &&
      matchingVerification.criteriaKey === criteriaKey() &&
      sameIds(ids, matchingVerification.ids)
      ? matchingVerification.ids
      : null;
  }

  function invalidateBulkPreview() {
    previewRevision++;
    previewAbort?.abort();
    previewLoading = false;
    cachedPreview = null;
    if (pendingDeletion?.kind === 'bulk' && !deletionInProgress) {
      pendingDeletion = null;
      deleteModal?.hide();
    }
    clearTimeout(confirmationTimer);
  }

  function observeCriteria() {
    if (!bulkEnabled || observedCriteriaKey === criteriaKey()) return;
    observedCriteriaKey = criteriaKey();
    selectedRecordIds.clear();
    selectionRevision++;
    matchingVerification = null;
    clearTimeout(verificationTimer);
    scopeComplete = false;
    invalidateBulkPreview();
  }

  function syncBulkControls() {
    if (!bulkEnabled) return;
    const unavailable = busy();
    const pageIds = recordIds(currentItems.slice((currentPage - 1) * ITEMS_PER_PAGE, currentPage * ITEMS_PER_PAGE));
    const matched = matchingIds();
    const pageSelected = pageIds.filter((id) => selectedRecordIds.has(id)).length;
    const pageCheckbox = document.getElementById('catalogSelectPage');
    pageCheckbox.checked = pageIds.length > 0 && pageSelected === pageIds.length;
    pageCheckbox.indeterminate = pageSelected > 0 && pageSelected < pageIds.length;
    pageCheckbox.disabled = unavailable || !pageIds.length;
    tableBody.querySelectorAll('.catalog-select-record').forEach((checkbox) => {
      checkbox.checked = selectedRecordIds.has(numericRecordId(checkbox.dataset.recordId));
      checkbox.disabled = unavailable;
      checkbox.closest('tr').classList.toggle('catalog-row-selected', checkbox.checked);
    });
    tableBody.querySelectorAll('.catalog-row-delete').forEach((button) => {
      button.disabled =
        searchLoading ||
        previewLoading ||
        deletionInProgress ||
        recoveryLoading ||
        refreshingCatalog ||
        requiresRefresh;
    });
    const all = document.getElementById('catalogSelectMatching');
    const matchingSelected = matched?.filter((id) => selectedRecordIds.has(id)).length || 0;
    all.checked = Boolean(matched?.length && matchingSelected === matched.length);
    all.indeterminate = matched
      ? matchingSelected > 0 && matchingSelected < matched.length
      : selectedRecordIds.size > 0;
    all.disabled = unavailable || !matched?.length;
    document.getElementById('catalogSelectionBar').hidden = selectedRecordIds.size === 0;
    document.getElementById('catalogMatchingCount').textContent = matched ? String(matched.length) : '';
    document.getElementById('catalogClearSelection').disabled = unavailable || selectedRecordIds.size === 0;
    document.getElementById('catalogBulkDelete').disabled = unavailable || selectedRecordIds.size === 0;
    document.getElementById('catalogBulkDeleteLabel').textContent = `Delete records (${selectedRecordIds.size})`;
    const explanation = document.getElementById('catalogMatchingExplanation');
    explanation.textContent = searchLoading
      ? 'Loading matching records…'
      : previewLoading
        ? 'Preparing a verified preview…'
        : requiresRefresh
          ? 'Refresh catalog results before requesting another deletion preview.'
          : searchRecovery
            ? 'Resolve the pending search cleanup before another bulk deletion.'
            : matched
              ? matched.length
                ? ''
                : 'No matching records.'
              : scopeExplanation;
    explanation.hidden = !explanation.textContent;
    const verify = document.getElementById('catalogVerifyMatching');
    verify.hidden = Boolean(matched) || searchLoading || requiresRefresh;
    verify.disabled = unavailable;
    document.getElementById('catalogBulkRefreshSection').hidden = !requiresRefresh;
    const recoveryPanel = document.getElementById('catalogSearchRecovery');
    recoveryPanel.hidden = !searchRecovery;
    if (searchRecovery) {
      document.getElementById('catalogSearchRecoverySummary').textContent =
        `Search cleanup is pending for ${searchRecovery.ids.length} records. Database deletion will not be repeated.`;
      const retry = document.getElementById('catalogRetrySearchCleanup');
      retry.disabled = recoveryLoading || deletionInProgress || previewLoading;
      retry.textContent = recoveryLoading ? 'Retrying search cleanup…' : 'Retry search cleanup';
    }
    syncBulkConfirmation();
  }

  function syncBulkConfirmation() {
    if (pendingDeletion?.kind !== 'bulk') return;
    const expired = pendingDeletion.expiresAt <= Date.now();
    const changed =
      pendingDeletion.criteriaKey !== criteriaKey() || pendingDeletion.selectionRevision !== selectionRevision;
    const needsAcknowledgement = Boolean(pendingDeletion.requiredAcknowledgement);
    const acknowledged =
      !needsAcknowledgement ||
      document.getElementById('catalogBulkAcknowledgementInput').value === 'DELETE SLC ITEM CATALOG';
    deleteConfirmButton.disabled = deletionInProgress || searchLoading || expired || changed || !acknowledged;
    document.getElementById('catalogBulkConfirmationStatus').textContent = expired
      ? 'This confirmation expired. Close it and request a new preview.'
      : changed
        ? 'The selection or criteria changed. Request a new preview.'
        : '';
  }

  function selectionChanged() {
    selectionRevision++;
    invalidateBulkPreview();
    syncBulkControls();
  }

  async function bulkRequest(operation, body, signal) {
    const response = await fetch(`/catalog/bulk-delete/${operation}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-SPLICE-CSRF': '1' },
      body: JSON.stringify(body),
      signal,
    });
    return { response, result: await response.json().catch(() => null) };
  }

  function previewError(response, result) {
    const blockers = result?.blockers?.map((blocker) => blocker.id).filter((id) => numericRecordId(id) !== null) || [];
    return (
      (result?.message ||
        (response.status === 401 || response.status === 403
          ? 'Sign in as an administrator and reload the catalog before deleting records.'
          : 'The deletion preview could not be verified. No records were deleted.')) +
      (blockers.length
        ? ` Records with validation history: ${blockers.slice(0, 8).join(', ')}${blockers.length > 8 ? '…' : ''}. No records were deleted.`
        : '')
    );
  }

  function verifiedPreview(result, scope) {
    if (
      !result?.success ||
      result.scope !== scope ||
      result.catalog !== 'SLC Item Catalog' ||
      result.canExecute !== true ||
      !Array.isArray(result.blockers) ||
      result.blockers.length !== 0 ||
      !Array.isArray(result.ids) ||
      result.ids.some((id) => typeof id !== 'number' || numericRecordId(id) === null) ||
      !result.ids.length ||
      new Set(result.ids).size !== result.ids.length ||
      result.count !== result.ids.length ||
      ![null, 'DELETE SLC ITEM CATALOG'].includes(result.requiredAcknowledgement) ||
      (scope === 'catalog' && !result.requiredAcknowledgement) ||
      typeof result.confirmationToken !== 'string' ||
      !/^[\w-]{43}$/.test(result.confirmationToken) ||
      !(Date.parse(result.expiresAt) > Date.now())
    ) {
      throw new Error('The server preview could not be verified. Refresh results and request a new preview.');
    }
    return {
      scope,
      ids: result.ids.map(Number),
      count: result.count,
      requiredAcknowledgement: result.requiredAcknowledgement,
      token: result.confirmationToken,
      expiresAt: Date.parse(result.expiresAt),
      criteria: result.criteria || (scope === 'selected' ? acceptedCriteria : null),
      criteriaKey: criteriaKey(),
      selectionRevision,
    };
  }

  function openBulkConfirmation(preview) {
    pendingDeletion = { ...preview, kind: 'bulk', selectionRevision };
    deleteOpener = document.getElementById('catalogBulkDelete');
    document.getElementById('catalogDeleteHeading').textContent = 'Delete catalog records?';
    document.getElementById('catalogDeleteTitle').textContent =
      `SLC Item Catalog — ${preview.count} ${preview.count === 1 ? 'record' : 'records'}`;
    document.getElementById('catalogDeletePlatform').hidden = true;
    document.getElementById('catalogBulkDetails').hidden = false;
    document.getElementById('catalogBulkScopeSummary').textContent = {
      selected: 'Delete the selected records.',
      matching: 'Delete all records matching the current search and filters, across all pages.',
      catalog: 'Delete all confirmed records in this catalog.',
    }[preview.scope];
    const summary = [];
    if (preview.criteria?.query) summary.push(`Search: “${preview.criteria.query}”`);
    (window.filterSections || []).forEach((field) => {
      const values = preview.criteria?.selectedFilters?.[field.key];
      if (values?.length) summary.push(`${field.label}: ${values.join(', ')}`);
    });
    if (preview.criteria?.keyword) summary.push(`Clicked keyword: ${preview.criteria.keyword}`);
    document.getElementById('catalogBulkCriteria').textContent = summary.join(' · ');
    document.getElementById('catalogBulkAcknowledgement').hidden = !preview.requiredAcknowledgement;
    document.getElementById('catalogBulkAcknowledgementInput').value = '';
    document.getElementById('catalogDeleteWarning').textContent =
      'This permanently deletes these records from the catalog and search index. This action cannot be undone.';
    document.getElementById('catalogDeleteButtonLabel').textContent =
      `Delete ${preview.count} ${preview.count === 1 ? 'record' : 'records'}`;
    clearTimeout(confirmationTimer);
    confirmationTimer = setTimeout(syncBulkConfirmation, Math.max(1, preview.expiresAt - Date.now() + 1));
    syncBulkConfirmation();
    deleteModal.show();
  }

  async function requestBulkPreview(scope, verifyOnly = false) {
    if (!bulkEnabled || busy() || deleteModalElement.classList.contains('show')) return;
    const key = criteriaKey();
    const ids = [...selectedRecordIds].sort((a, b) => a - b);
    if ((scope === 'selected' && !ids.length) || (scope === 'matching' && !verifyOnly && !matchingIds()?.length))
      return;
    const requestKey = JSON.stringify({ scope, criteria: key, ids: scope === 'selected' ? ids : null });
    const reusable =
      cachedPreview?.requestKey === requestKey
        ? cachedPreview
        : matchingVerification?.requestKey === requestKey
          ? matchingVerification
          : null;
    if (!verifyOnly && reusable?.expiresAt > Date.now()) {
      openBulkConfirmation(reusable);
      return;
    }
    previewLoading = true;
    const revision = ++previewRevision;
    previewAbort = new AbortController();
    syncBulkControls();
    try {
      const { response, result } = await bulkRequest(
        'preview',
        scope === 'selected'
          ? { scope, ids }
          : scope === 'matching'
            ? { scope, criteria: matchingCriteria() }
            : { scope },
        previewAbort.signal,
      );
      if (revision !== previewRevision || key !== criteriaKey()) return;
      if (!response.ok || !result?.success) {
        if (verifyOnly) {
          matchingVerification = null;
          scopeExplanation = previewError(response, result);
        }
        showDeletionFeedback({
          kind: 'error',
          heading: 'Deletion preview unavailable',
          message: previewError(response, result),
        });
        return;
      }
      const preview = { ...verifiedPreview(result, scope), requestKey };
      if (scope === 'selected' && !sameIds(preview.ids, ids))
        throw new Error('The preview changed the selected IDs. Refresh results before retrying.');
      if (scope === 'matching' && !sameIds(preview.ids, recordIds(currentItems))) {
        await updateResults(true);
        showDeletionFeedback({
          kind: 'error',
          heading: 'Matching records changed',
          message: 'Results were refreshed. Review them and request a new preview.',
        });
        return;
      }
      cachedPreview = preview;
      if (scope === 'matching') {
        matchingVerification = preview;
        clearTimeout(verificationTimer);
        verificationTimer = setTimeout(
          () => {
            matchingVerification = null;
            syncBulkControls();
          },
          Math.max(1, preview.expiresAt - Date.now() + 1),
        );
      }
      if (!verifyOnly) openBulkConfirmation(preview);
    } catch (error) {
      if (revision !== previewRevision || error.name === 'AbortError') return;
      showDeletionFeedback({
        kind: 'error',
        heading: 'Deletion preview unavailable',
        message: error.message || 'No preview could be confirmed. No records were deleted.',
      });
    } finally {
      if (revision === previewRevision) {
        previewLoading = false;
        syncBulkControls();
      }
    }
  }

  async function refreshFilterChoices() {
    const key = criteriaKey();
    const response = await fetch(location.pathname + location.search, {
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (!response.ok) throw new Error('Filter values could not be refreshed. Reload the catalog to update them.');
    const page = new DOMParser().parseFromString(await response.text(), 'text/html');
    const fresh = page.getElementById('catalogData');
    if (!fresh) throw new Error('Filter values could not be refreshed. Reload the catalog to update them.');
    const data = JSON.parse(fresh.textContent);
    if (key !== criteriaKey()) return;
    const selected = getSelectedFilterValues();
    catalogData.selectedFilters = selected;
    (data.filterSections || []).forEach((section) => {
      if (section.type === 'ontology') return;
      const container = form.querySelector(`[data-filter-options="${section.key}"]`);
      if (!container) return;
      const choices = [...new Set([...(section.choices || []), ...(selected[section.key] || [])])];
      container.replaceChildren();
      choices.forEach((choice) => {
        const label = document.createElement('label');
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        label.className = 'catalog-filter-chip';
        checkbox.className = 'filter-option-input visually-hidden';
        checkbox.name = section.key;
        checkbox.dataset.filterOption = section.key;
        checkbox.value = choice;
        checkbox.checked = (selected[section.key] || []).includes(choice);
        const text = document.createElement('span');
        text.textContent = choice;
        label.append(checkbox, text);
        container.append(label);
      });
    });
  }

  async function refreshAfterBulkDeletion() {
    refreshingCatalog = true;
    syncBulkControls();
    try {
      const refreshed = await updateResults(true);
      if (!refreshed) throw new Error('Catalog results could not be refreshed. Refresh them before another deletion.');
      await refreshFilterChoices();
      requiresRefresh = false;
      return '';
    } catch (error) {
      requiresRefresh = true;
      return ' ' + error.message;
    } finally {
      refreshingCatalog = false;
      syncBulkControls();
    }
  }

  function rememberRecovery(result, ids) {
    const expiresAt = Date.parse(result?.recoveryExpiresAt);
    searchRecovery =
      typeof result?.recoveryToken === 'string' && /^[\w-]{43}$/.test(result.recoveryToken) && expiresAt > Date.now()
        ? { token: result.recoveryToken, ids: [...ids], expiresAt }
        : null;
  }

  async function executeBulkPreview() {
    syncBulkConfirmation();
    if (deletionInProgress || pendingDeletion?.kind !== 'bulk' || deleteConfirmButton.disabled) return;
    const pending = pendingDeletion;
    cachedPreview = null;
    matchingVerification = null;
    invalidateSearch();
    deletionInProgress = true;
    setDeletionBusy(true);
    syncBulkControls();
    try {
      const { response, result } = await bulkRequest('execute', {
        confirmationToken: pending.token,
        ...(pending.requiredAcknowledgement
          ? { acknowledgement: document.getElementById('catalogBulkAcknowledgementInput').value }
          : {}),
      });
      if (result?.deleted && (!Array.isArray(result.ids) || !sameIds(pending.ids, result.ids))) {
        throw new Error('The server outcome could not be matched to the confirmed records.');
      }
      if (result?.deleted === true) {
        removeDeletedRecords(pending.ids);
        const warning = await refreshAfterBulkDeletion();
        if (response.ok && result.success && result.searchSynced === true) {
          deletionFeedback = {
            kind: warning ? 'partial' : 'success',
            heading: 'Records deleted successfully',
            message:
              `${pending.count} ${pending.count === 1 ? 'record was' : 'records were'} deleted from the SLC Item Catalog.` +
              warning,
          };
        } else {
          rememberRecovery(result, pending.ids);
          deletionFeedback = {
            kind: 'partial',
            heading: 'Records deleted; search cleanup unconfirmed',
            message:
              (result.message ||
                `${pending.count} records were deleted from the database, but search cleanup remains unconfirmed.`) +
              warning +
              (!searchRecovery
                ? ' Search recovery is unavailable or expired; contact an administrator for targeted cleanup.'
                : ''),
          };
        }
      } else if (response.ok || response.status >= 500 || !result) {
        throw new Error(result?.message || 'The execution outcome could not be confirmed.');
      } else {
        deletionFeedback = {
          kind: 'error',
          heading: 'Deletion was not completed',
          message: result.message || 'Request a new preview and confirmation before trying again.',
        };
      }
    } catch (error) {
      requiresRefresh = true;
      selectedRecordIds.clear();
      selectionRevision++;
      const warning = await refreshAfterBulkDeletion();
      deletionFeedback = {
        kind: 'error',
        heading: 'Deletion outcome unconfirmed',
        message:
          `${error.message || 'Check your connection.'} The request will not be retried. Review refreshed results before requesting a new preview.` +
          warning,
      };
    } finally {
      pendingDeletion = null;
      deletionInProgress = false;
      setDeletionBusy(false);
      deleteModal.hide();
      syncBulkControls();
    }
  }

  async function retrySearchCleanup() {
    if (!searchRecovery || recoveryLoading || deletionInProgress || previewLoading) return;
    const recovery = searchRecovery;
    if (recovery.expiresAt <= Date.now()) {
      searchRecovery = null;
      showDeletionFeedback({
        kind: 'partial',
        heading: 'Search recovery expired',
        message:
          'The recovery confirmation expired. No database deletion was repeated. Contact an administrator for targeted search cleanup.',
      });
      syncBulkControls();
      return;
    }
    recoveryLoading = true;
    syncBulkControls();
    try {
      const { response, result } = await bulkRequest('execute', { recoveryToken: recovery.token });
      if (!Array.isArray(result?.ids) || !sameIds(recovery.ids, result.ids)) {
        searchRecovery = null;
        throw new Error(result?.message || 'The search-cleanup outcome could not be verified.');
      }
      if (response.ok && result.success && result.recovered && result.searchSynced === true) {
        searchRecovery = null;
        const warning = await refreshAfterBulkDeletion();
        showDeletionFeedback({
          kind: warning ? 'partial' : 'success',
          heading: 'Search cleanup confirmed',
          message:
            `Search cleanup was confirmed for ${recovery.ids.length} records. No database deletion was repeated.` +
            warning,
        });
      } else {
        rememberRecovery(result, recovery.ids);
        showDeletionFeedback({
          kind: 'partial',
          heading: 'Search cleanup still unconfirmed',
          message:
            (result?.message || 'Search cleanup could not be confirmed. No database deletion was repeated.') +
            (!searchRecovery
              ? ' Recovery is unavailable or expired; contact an administrator for targeted cleanup.'
              : ''),
        });
      }
    } catch (error) {
      searchRecovery = null;
      showDeletionFeedback({
        kind: 'partial',
        heading: 'Search cleanup outcome unconfirmed',
        message: `${error.message} No database deletion was repeated. The request will not be retried automatically; contact an administrator for targeted cleanup.`,
      });
    } finally {
      recoveryLoading = false;
      syncBulkControls();
    }
  }

  if (bulkEnabled) {
    tableBody.addEventListener('change', (event) => {
      const checkbox = event.target.closest('.catalog-select-record');
      if (!checkbox || busy()) return;
      const id = numericRecordId(checkbox.dataset.recordId);
      if (id === null) return;
      if (checkbox.checked) selectedRecordIds.add(id);
      else selectedRecordIds.delete(id);
      selectionChanged();
    });
    document.getElementById('catalogSelectPage').addEventListener('change', (event) => {
      if (busy()) return;
      recordIds(currentItems.slice((currentPage - 1) * ITEMS_PER_PAGE, currentPage * ITEMS_PER_PAGE)).forEach((id) => {
        if (event.target.checked) selectedRecordIds.add(id);
        else selectedRecordIds.delete(id);
      });
      selectionChanged();
    });
    document.getElementById('catalogSelectMatching').addEventListener('change', (event) => {
      const ids = matchingIds();
      if (busy() || !ids) return;
      ids.forEach((id) => {
        if (event.target.checked) selectedRecordIds.add(id);
        else selectedRecordIds.delete(id);
      });
      selectionChanged();
    });
    document.getElementById('catalogClearSelection').addEventListener('click', () => {
      selectedRecordIds.clear();
      selectionChanged();
    });
    document.getElementById('catalogBulkDelete').addEventListener('click', () => {
      void requestBulkPreview('selected');
    });
    document.getElementById('catalogVerifyMatching').addEventListener('click', () => {
      void requestBulkPreview('matching', true);
    });
    document.getElementById('catalogBulkAcknowledgementInput').addEventListener('input', syncBulkConfirmation);
    document.getElementById('catalogRetrySearchCleanup').addEventListener('click', () => {
      void retrySearchCleanup();
    });
    document.getElementById('catalogBulkRefresh').addEventListener('click', async () => {
      const warning = await refreshAfterBulkDeletion();
      showDeletionFeedback({
        kind: warning ? 'error' : 'success',
        heading: warning ? 'Refresh incomplete' : 'Catalog refreshed',
        message: warning || 'Review the refreshed catalog and request a new preview before deleting.',
      });
    });
  }

  function showDeletionFeedback({ kind, message, heading }) {
    const toast = document.getElementById('catalogDeleteToast');
    toast.setAttribute('role', kind === 'success' ? 'status' : 'alert');
    toast.setAttribute('aria-live', kind === 'success' ? 'polite' : 'assertive');
    toast.classList.toggle('border-primary', kind === 'success');
    toast.classList.toggle('border-warning', kind === 'partial');
    toast.classList.toggle('border-danger', kind === 'error');
    document.getElementById('catalogDeleteFeedbackHeading').textContent =
      heading ||
      (kind === 'success'
        ? 'Record deleted successfully'
        : kind === 'partial'
          ? 'Search cleanup needs attention'
          : 'Record could not be deleted');
    document.getElementById('catalogDeleteFeedbackMessage').textContent = message;
    bootstrap.Toast.getOrCreateInstance(toast, { autohide: false }).show();
    syncBulkControls();
  }

  function openDeleteConfirmation(button) {
    if (
      !deleteModal ||
      deletionInProgress ||
      previewLoading ||
      searchLoading ||
      deleteModalElement.classList.contains('show')
    )
      return;
    // Capture one record now, so later result updates cannot change the target.
    pendingDeletion = {
      id: button.dataset.itemId,
      title: button.dataset.itemTitle,
      platform: button.dataset.itemPlatform,
    };
    deleteOpener = button.closest('.dropdown').querySelector('.catalog-row-actions-toggle');
    document.getElementById('catalogDeleteHeading').textContent = 'Delete catalog record?';
    document.getElementById('catalogBulkDetails').hidden = true;
    document.getElementById('catalogDeleteWarning').textContent =
      'This permanently deletes this record from the catalog and search index. This action cannot be undone.';
    document.getElementById('catalogDeleteButtonLabel').textContent = 'Delete record';
    deleteConfirmButton.disabled = false;
    document.getElementById('catalogDeleteTitle').textContent = pendingDeletion.title;
    const platform = document.getElementById('catalogDeletePlatform');
    platform.textContent = pendingDeletion.platform || '';
    platform.hidden = !pendingDeletion.platform;
    deleteModal.show();
  }

  function setDeletionBusy(busy) {
    deleteModalElement.querySelectorAll('button').forEach((button) => {
      button.disabled = busy;
    });
    deleteConfirmButton.setAttribute('aria-busy', String(busy));
    document.getElementById('catalogDeleteSpinner').hidden = !busy;
    document.getElementById('catalogDeleteButtonLabel').textContent = busy
      ? 'Deleting…'
      : pendingDeletion?.kind === 'bulk'
        ? `Delete ${pendingDeletion.count} ${pendingDeletion.count === 1 ? 'record' : 'records'}`
        : 'Delete record';
    syncBulkConfirmation();
  }

  function removeDeletedRecord(id) {
    removeDeletedRecords([Number(id)]);
  }

  function removeDeletedRecords(ids) {
    const removed = new Set(ids.map(String));
    removed.forEach((id) => {
      deletedRecordIds.add(id);
      selectedRecordIds.delete(Number(id));
    });
    cachedPreview = null;
    matchingVerification = null;
    scopeComplete = false;
    allItems = allItems.filter((item) => !removed.has(String(item.id)));
    window.allItems = allItems;
    searchResults = searchResults.filter((item) => !removed.has(String(item.id)));
    const filtered = filterItems();
    currentItems = [...filtered];
    window.currentItems = [...filtered];
    currentPage = Math.max(1, Math.min(currentPage, Math.ceil(filtered.length / ITEMS_PER_PAGE)));
    renderTable(filtered, currentPage);
    renderPagination(filtered.length);
    syncBulkControls();
    syncFilterPresentation();
  }

  async function deleteCatalogRow() {
    if (deletionInProgress || !pendingDeletion) return;
    const { id, title } = pendingDeletion;
    deletionInProgress = true;
    setDeletionBusy(true);
    syncBulkControls();
    try {
      const response = await fetch(`/catalog/${encodeURIComponent(id)}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-SPLICE-CSRF': '1' },
        body: '{}',
      });
      const result = await response.json().catch(() => null);
      if ((result?.success || result?.deleted) && String(result.id) !== id) {
        deletionFeedback = {
          kind: 'error',
          message: 'The server response could not be matched to this record. Refresh the catalog before retrying.',
        };
      } else if (response.ok && result?.success && result.deleted) {
        removeDeletedRecord(id);
        deletionFeedback = { kind: 'success', message: `“${title}” has been removed from the catalog.` };
      } else if (result?.deleted) {
        removeDeletedRecord(id);
        deletionFeedback = {
          kind: 'partial',
          message:
            result.message ||
            'The record was removed from the database, but search cleanup could not be confirmed. Contact an administrator before retrying.',
        };
      } else {
        const message =
          response.status === 401
            ? 'Sign in as an administrator before deleting catalog items.'
            : response.status === 403
              ? 'Deletion was not authorized. Reload the page and sign in as an administrator.'
              : result?.message || 'Unable to complete deletion. Refresh the catalog before retrying.';
        deletionFeedback = { kind: 'error', message };
        if (response.status === 404) removeDeletedRecord(id);
      }
    } catch {
      deletionFeedback = {
        kind: 'error',
        message: 'Unable to confirm deletion. Check your connection and refresh the catalog before retrying.',
      };
    } finally {
      pendingDeletion = null;
      deletionInProgress = false;
      setDeletionBusy(false);
      deleteModal.hide();
      syncBulkControls();
    }
  }

  if (deleteModal) {
    deleteConfirmButton.addEventListener('click', () => {
      if (pendingDeletion?.kind === 'bulk') void executeBulkPreview();
      else void deleteCatalogRow();
    });
    deleteModalElement.addEventListener('shown.bs.modal', () => document.getElementById('catalogDeleteCancel').focus());
    deleteModalElement.addEventListener('hide.bs.modal', (event) => {
      if (deletionInProgress) event.preventDefault();
    });
    deleteModalElement.addEventListener('hidden.bs.modal', () => {
      pendingDeletion = null;
      clearTimeout(confirmationTimer);
      const focusTarget = deleteOpener?.isConnected
        ? deleteOpener
        : tableBody.querySelector('.catalog-row-actions-toggle');
      if (focusTarget) focusTarget.focus();
      else {
        document.getElementById('recordCount').tabIndex = -1;
        document.getElementById('recordCount').focus();
      }
      if (deletionFeedback) {
        showDeletionFeedback(deletionFeedback);
        deletionFeedback = null;
      }
    });
  }

  tableBody.addEventListener('click', function (e) {
    const deleteButton = e.target.closest('.catalog-row-delete');
    if (deleteButton) {
      openDeleteConfirmation(deleteButton);
      return;
    }
    if (e.target.classList.contains('keyword-link')) {
      handleKeywordSearch.call(e.target, e);
    }
    if (e.target.classList.contains('feature-link')) {
      e.preventDefault();
      const feature = e.target.dataset.feature;
      const featureCheckbox = [...form.querySelectorAll('[data-filter-option="features"]')].find(
        (input) => input.value === feature,
      );
      if (featureCheckbox) {
        featureCheckbox.checked = true;
        setFilterSectionExpanded('features', true);
        updateResults();
      }
    }
  });

  const itemsPerPageSelect = document.getElementById('itemsPerPage');
  const initialState = new URLSearchParams(window.location.search);
  if (
    itemsPerPageSelect &&
    [...itemsPerPageSelect.options].some((option) => option.value === initialState.get('itemsPerPage'))
  ) {
    itemsPerPageSelect.value = initialState.get('itemsPerPage');
  }
  let ITEMS_PER_PAGE = parseInt(itemsPerPageSelect?.value || '25', 10);
  const requestedPage = Number(initialState.get('page'));
  let currentPage = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;

  if (itemsPerPageSelect) {
    itemsPerPageSelect.addEventListener('change', () => {
      ITEMS_PER_PAGE = parseInt(itemsPerPageSelect.value, 10) || 25;
      currentPage = 1;

      const filtered = filterItems();
      renderTable(filtered, currentPage);
      renderPagination(filtered.length);
    });
  }

  // Matching is authoritative on the server; local pagination only slices these results.
  function filterItems() {
    return searchResults;
  }

  // Same legacy URL policy as safeCatalogURL on the server: HTTP(S) or a
  // site-root-relative URL, with no credentials, controls or backslashes.
  function safeMetadataURL(value) {
    if (typeof value !== 'string') return null;
    const text = value.trim();
    // eslint-disable-next-line no-control-regex -- deliberately reject ASCII controls in URLs.
    if (!text || /[\u0000-\u0020\u007f\\]/.test(text) || text.startsWith('//')) return null;
    if (!/^https?:\/\//i.test(text) && !text.startsWith('/')) return null;
    try {
      const url = new URL(text, location.origin);
      return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? text : null;
    } catch {
      return null;
    }
  }

  function catalogLink(text, href, className = '') {
    const link = document.createElement('a');
    link.href = href;
    link.className = className;
    link.textContent = String(text ?? '');
    return link;
  }

  function filterLinks(cell, values, kind) {
    values.forEach((value, index) => {
      if (index) cell.append(document.createTextNode(', '));
      const link = catalogLink(value, '#', `${kind}-link`);
      link.dataset[kind] = value;
      cell.append(link);
    });
  }

  function refreshEditReturnLinks() {
    const returnTo = location.pathname + location.search + location.hash;
    tableBody.querySelectorAll('.catalog-row-edit').forEach((link) => {
      const url = new URL(link.href);
      url.searchParams.set('returnTo', returnTo);
      link.href = url.pathname + url.search;
    });
  }
  window.addEventListener('hashchange', refreshEditReturnLinks);

  function renderTable(items, page) {
    const recordCountEl = document.getElementById('recordCount');
    tableBody.querySelectorAll('.catalog-row-actions-toggle').forEach((toggle) => {
      window.bootstrap?.Dropdown.getInstance(toggle)?.dispose();
    });
    tableBody.replaceChildren();
    if (!items || items.length === 0) {
      const row = document.createElement('tr');
      const cell = row.insertCell();
      cell.colSpan = rowActionsTemplate ? (bulkEnabled ? 8 : 7) : 6;
      cell.style.textAlign = 'center';
      cell.textContent = 'No results found.';
      tableBody.append(row);
      if (recordCountEl) recordCountEl.textContent = 'Showing 0 results';
      syncBulkControls();
      return;
    }

    const start = (page - 1) * ITEMS_PER_PAGE;
    const paginatedItems = items.slice(start, start + ITEMS_PER_PAGE);
    const fragment = document.createDocumentFragment();
    paginatedItems.forEach((item, index) => {
      const row = document.createElement('tr');
      if (bulkEnabled) {
        const cell = row.insertCell();
        cell.className = 'catalog-selection-cell';
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.className = 'form-check-input catalog-select-record';
        checkbox.dataset.recordId = item.id;
        checkbox.setAttribute('aria-label', `Select ${item.title} for deletion`);
        checkbox.disabled = true;
        cell.append(checkbox);
      }
      row.insertCell().textContent = String(start + index + 1);
      const titleCell = row.insertCell();
      titleCell.setAttribute('scope', 'row');
      const viewLink = catalogLink(item.title, `/catalog/item/${encodeURIComponent(item.id)}`);
      viewLink.dataset.usageEntryClick = '';
      viewLink.dataset.catalogType = 'SLC_ITEM';
      viewLink.dataset.itemIdentifier = encodeURIComponent(item.persistentID);
      viewLink.style.textDecoration = 'underline';
      viewLink.style.color = '#0000EE';
      titleCell.append(viewLink);
      filterLinks(row.insertCell(), parseFieldValues(item.features), 'feature');
      const description = document.createElement('span');
      description.className = 'short-description';
      const fullDescription = String(item.description ?? '');
      description.dataset.description = fullDescription;
      description.style.cursor = 'pointer';
      const words = fullDescription.trim().split(/\s+/);
      description.textContent = words.length > 20 ? words.slice(0, 20).join(' ') + '...' : fullDescription;
      row.insertCell().append(description);
      const platformCell = row.insertCell();
      const url = safeMetadataURL(item.iframe_url);
      if (url) {
        const platformLink = catalogLink(item.platform_name, url);
        platformLink.target = '_blank';
        platformLink.rel = 'noopener noreferrer';
        platformLink.dataset.usageExternalClick = '';
        platformLink.dataset.itemPersistentId = encodeURIComponent(item.persistentID);
        platformLink.dataset.linkType = 'iframe_url';
        platformCell.append(platformLink);
      } else platformCell.textContent = String(item.platform_name ?? '');
      filterLinks(row.insertCell(), parseKeywords(item.keywords), 'keyword');

      // This template is supplied only for authenticated administrators.
      if (rowActionsTemplate) {
        const cell = row.insertCell();
        cell.className = 'catalog-row-actions';
        const actions = rowActionsTemplate.content.cloneNode(true);
        const toggle = actions.querySelector('.catalog-row-actions-toggle');
        const actionId = `catalog-row-actions-${start + index}`;
        toggle.id = actionId;
        toggle.setAttribute('aria-label', `Actions for ${item.title}`);
        actions.querySelector('.dropdown-menu').setAttribute('aria-labelledby', actionId);
        const view = actions.querySelector('.catalog-row-view');
        view.href = `/catalog/item/${encodeURIComponent(item.id)}`;
        view.dataset.itemIdentifier = encodeURIComponent(item.persistentID);
        actions.querySelector('.catalog-row-edit').href = `/catalog/item/${encodeURIComponent(item.id)}/edit`;
        const deleteButton = actions.querySelector('.catalog-row-delete');
        deleteButton.dataset.itemId = item.id;
        deleteButton.dataset.itemTitle = item.title;
        deleteButton.dataset.itemPlatform = item.platform_name || '';
        cell.append(actions);
      }
      fragment.append(row);
    });
    tableBody.append(fragment);
    refreshEditReturnLinks();
    if (recordCountEl) {
      recordCountEl.textContent = `Showing ${start + 1}-${Math.min(page * ITEMS_PER_PAGE, items.length)} of ${items.length} results`;
    }
    syncBulkControls();
  }

  const pageNumbers = document.getElementById('catalogPageNumbers');
  const pageInput = document.getElementById('catalogPageInput');
  const pageForm = document.getElementById('catalogPageForm');
  const pageError = document.getElementById('catalogPageError');
  const pageActions = Object.fromEntries(
    [...paginationContainer.querySelectorAll('[data-page-action]')].map((button) => [button.dataset.pageAction, button]),
  );

  function clearPageError() {
    pageInput.removeAttribute('aria-invalid');
    pageInput.classList.remove('is-invalid');
    pageError.textContent = '';
    pageError.hidden = true;
  }
  pageInput.addEventListener('input', clearPageError);

  function changePage(page, source) {
    const filtered = filterItems();
    const totalPages = Math.ceil(filtered.length / ITEMS_PER_PAGE);
    if (!Number.isSafeInteger(page) || page < 1 || page > totalPages) return;
    if (page === currentPage) {
      pageInput.value = String(currentPage);
      clearPageError();
      return;
    }

    // Replacing variable-height rows can move the bottom controls, and a shorter
    // document can clamp scrollY. Measure the controls, not the old scroll offset.
    // Only explicit pagination preserves this viewport position; filters retain
    // their existing behavior. No timers or unconditional scroll-to-top.
    const previousTop = paginationContainer.getBoundingClientRect().top;
    currentPage = page;
    renderTable(filtered, currentPage);
    renderPagination(filtered.length);
    // First/Prev/Next/Last and the form survive rendering. Number buttons are
    // rebuilt; focus the current page if the source disappeared or is disabled.
    const focusTarget = source?.isConnected && !source.disabled
      ? source
      : pageNumbers.querySelector('[aria-current="page"]');
    focusTarget?.focus({ preventScroll: true });
    const movement = paginationContainer.getBoundingClientRect().top - previousTop;
    window.scrollBy({ top: movement, left: 0, behavior: 'instant' });
  }

  paginationContainer.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-page-action], button[data-page-number]');
    if (!button || button.disabled) return;
    const totalPages = Math.ceil(filterItems().length / ITEMS_PER_PAGE);
    const targets = { first: 1, previous: currentPage - 1, next: currentPage + 1, last: totalPages };
    changePage(button.dataset.pageAction ? targets[button.dataset.pageAction] : Number(button.dataset.pageNumber), button);
  });

  pageForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const totalPages = Math.ceil(filterItems().length / ITEMS_PER_PAGE);
    const value = pageInput.value.trim();
    const page = Number(value);
    if (!totalPages) return;
    if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(page) || page < 1 || page > totalPages) {
      pageInput.setAttribute('aria-invalid', 'true');
      pageInput.classList.add('is-invalid');
      pageError.textContent = `Enter a whole page number from 1 to ${totalPages}.`;
      pageError.hidden = false;
      pageInput.focus({ preventScroll: true });
      return;
    }
    changePage(page, document.activeElement);
  });

  function renderPagination(totalItems) {
    updateURL(true);
    const totalPages = Math.ceil(totalItems / ITEMS_PER_PAGE);
    pageActions.first.disabled = pageActions.previous.disabled = currentPage <= 1 || !totalPages;
    pageActions.last.disabled = pageActions.next.disabled = currentPage >= totalPages;
    pageInput.disabled = document.getElementById('catalogPageGo').disabled = totalPages === 0;
    pageInput.value = totalPages ? String(currentPage) : '';
    document.getElementById('catalogPageTotal').textContent = `of ${totalPages}`;
    clearPageError();
    pageNumbers.replaceChildren();

    // Keep five nearby numbers, shifting the window at either boundary, plus
    // the first/last anchors. Ellipses stand for omitted pages only.
    const start = Math.max(1, Math.min(currentPage - 2, totalPages - 4));
    const end = Math.min(totalPages, start + 4);
    const pages = new Set(totalPages ? [1, totalPages] : []);
    for (let page = start; page <= end; page++) pages.add(page);
    let previous = 0;
    [...pages].sort((a, b) => a - b).forEach((page) => {
      if (previous && page - previous > 1) {
        const gap = document.createElement('li');
        gap.className = 'ellipsis';
        gap.textContent = '…';
        gap.setAttribute('aria-hidden', 'true');
        pageNumbers.append(gap);
      }
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `page-link${page === currentPage ? ' active' : ''}`;
      button.dataset.pageNumber = page;
      button.textContent = page;
      button.setAttribute('aria-label', `Page ${page}`);
      if (page === currentPage) button.setAttribute('aria-current', 'page');
      item.append(button);
      pageNumbers.append(item);
      previous = page;
    });
  }

  function updateURL(replace = false) {
    const searchInput = searchForm.querySelector('input[name="query"]');
    const query = searchInput.value;
    const selectedFilters = getSelectedFilterValues();

    const params = new URLSearchParams();
    if (query) params.set('query', query);
    Object.entries(selectedFilters).forEach(([key, values]) => {
      values.forEach((value) => params.append(key, value));
    });
    if (activeKeyword) params.set('keyword', activeKeyword);
    if (currentPage > 1) params.set('page', String(currentPage));
    if (ITEMS_PER_PAGE !== 25) params.set('itemsPerPage', String(ITEMS_PER_PAGE));

    const queryString = params.toString();
    const newUrl = `${window.location.pathname}${queryString ? '?' + queryString : ''}${window.location.hash}`;
    if (newUrl !== window.location.pathname + window.location.search + window.location.hash) {
      history[replace ? 'replaceState' : 'pushState']({ path: newUrl }, '', newUrl);
    }
    refreshEditReturnLinks();
  }

  function renderResults(replaceHistory = false) {
    const filtered = filterItems();
    currentPage = Math.max(1, Math.min(currentPage, Math.ceil(filtered.length / ITEMS_PER_PAGE) || 1));
    currentItems = [...filtered];
    window.currentItems = [...filtered];
    renderTable(filtered, currentPage);
    updateURL(replaceHistory);
    renderPagination(filtered.length);
    syncFilterPresentation();
  }

  document.querySelectorAll('[data-filter-toggle]').forEach((toggle) => {
    toggle.addEventListener('click', function () {
      const key = this.dataset.filterToggle;
      const isExpanded = this.getAttribute('aria-expanded') === 'true';
      setFilterSectionExpanded(key, !isExpanded);
    });
  });

  form.addEventListener('change', (event) => {
    const checkbox = event.target.closest('[data-filter-option]');
    if (!checkbox) return;
    if (checkbox.checked) setFilterSectionExpanded(checkbox.dataset.filterOption, true);
    void updateResults();
  });

  async function handleKeywordSearch(e) {
    e.preventDefault();
    const keyword = this.dataset.keyword;
    activeKeyword = keyword;
    currentPage = 1;
    updateResults();
  }

  const searchForm = document.getElementById('searchForm');
  const searchInput = searchForm.querySelector('input[name="query"]');

  function debounce(func, delay) {
    let timeout;
    return function (...args) {
      clearTimeout(timeout);
      timeout = setTimeout(() => func.apply(this, args), delay);
    };
  }

  let searchRequest = 0;
  let searchAbort = null;

  function invalidateSearch() {
    searchRequest++;
    searchAbort?.abort();
  }

  async function updateResults(preservePage = false) {
    invalidateSearch();
    filterResultsLoading = true;
    filterResultsError = false;
    syncFilterPresentation();
    if (bulkEnabled) {
      observeCriteria();
      invalidateBulkPreview();
      searchLoading = true;
      syncBulkControls();
    }
    if (!preservePage) currentPage = 1;
    const request = searchRequest;
    searchAbort = new AbortController();
    const params = new URLSearchParams();
    if (searchInput.value) params.set('terms', searchInput.value);
    Object.entries(getSelectedFilterValues()).forEach(([key, values]) => {
      values.forEach((value) => params.append(key, value));
    });
    if (activeKeyword) params.set('keyword', activeKeyword);
    try {
      const response = await fetch(`/search/results?${params}`, { signal: searchAbort.signal });
      if (!response.ok) throw new Error('Catalog search failed');
      const data = await response.json();
      if (request !== searchRequest) return false;
      if (!Array.isArray(data.results)) throw new Error('Invalid catalog search response');
      filterResultsLoading = false;
      searchResults = data.results.filter((item) => !deletedRecordIds.has(String(item.id)));
      if (bulkEnabled) {
        acceptedCriteriaKey = criteriaKey();
        acceptedCriteria = data.scope?.criteria || null;
        const ids = recordIds(searchResults);
        scopeComplete =
          data.scope?.complete === true && data.scope.count === ids.length && ids.length === searchResults.length;
        scopeExplanation =
          'Matching completeness is unverified. Verify matching records before selecting or deleting all matches.';
        for (const id of selectedRecordIds) if (!ids.includes(id)) selectedRecordIds.delete(id);
        if (matchingVerification && !sameIds(matchingVerification.ids, ids)) matchingVerification = null;
        searchLoading = false;
        requiresRefresh = false;
      }
      // Pagination may have changed while this request was in flight. Keep that newer choice.
      renderResults(preservePage);
      return true;
    } catch (error) {
      if (request !== searchRequest || error.name === 'AbortError') return false;
      console.error('Unable to retrieve catalog results:', error);
      document.getElementById('recordCount').textContent = 'Unable to load results. Please try again.';
      filterResultsLoading = false;
      filterResultsError = true;
      syncFilterPresentation();
      if (bulkEnabled) {
        scopeComplete = false;
        matchingVerification = null;
        searchLoading = false;
        requiresRefresh = true;
        scopeExplanation =
          'Matching records could not be loaded. Refresh results before selecting records for deletion.';
        syncBulkControls();
        showDeletionFeedback({ kind: 'error', heading: 'Catalog results unavailable', message: scopeExplanation });
      }
      return false;
    }
  }

  const debouncedSearch = debounce((_query, preservePage = false) => {
    void updateResults(preservePage);
  }, 300);

  searchInput.addEventListener('input', (e) => {
    invalidateSearch();
    filterResultsLoading = true;
    syncFilterPresentation();
    if (bulkEnabled) {
      observeCriteria();
      searchLoading = true;
      syncBulkControls();
    }
    debouncedSearch(e.target.value);
  });

  searchForm.addEventListener('submit', (e) => {
    e.preventDefault();
    debouncedSearch(searchInput.value);
  });

  function applyFiltersFromURL() {
    const params = new URLSearchParams(window.location.search);
    const query = params.get('query');
    const kw = params.get('keyword');
    if (kw) activeKeyword = kw;

    if (query) searchInput.value = query;

    (window.filterSections || []).forEach((section) => {
      const values = params.getAll(section.key);
      document.querySelectorAll(`[data-filter-option="${section.key}"]`).forEach((cb) => {
        if (values.includes(cb.value)) cb.checked = true;
      });

      if (values.length > 0) {
        setFilterSectionExpanded(section.key, true);
      }
    });
  }

  applyFiltersFromURL();
  initOntologyFilters();

  void updateResults(true);
});
