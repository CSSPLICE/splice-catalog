window.currentItems = [];

document.addEventListener('DOMContentLoaded', function () {
  const catalogData = JSON.parse(document.getElementById('catalogData').textContent);
  let allItems = Array.isArray(catalogData.items) ? catalogData.items : [];
  window.allItems = allItems;
  window.filterSections = Array.isArray(catalogData.filterSections) ? catalogData.filterSections : [];
  let activeKeyword = null;
  const ontologyDescendantsByLabel = new Map();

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
      acc[section.key] = Array.from(document.querySelectorAll(`[data-filter-option="${section.key}"]:checked`)).map(
        (cb) => cb.value,
      );
      return acc;
    }, {});
  }

  function setFilterSectionExpanded(key, isExpanded) {
    const toggle = document.querySelector(`[data-filter-toggle="${key}"]`);
    const optionsContainer = document.querySelector(`[data-filter-options="${key}"]`);
    const caret = toggle?.querySelector('.filter-section-caret');

    if (toggle) {
      toggle.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');
    }
    if (caret) {
      caret.textContent = isExpanded ? 'v' : '>';
    }
    if (optionsContainer) {
      optionsContainer.style.display = isExpanded ? '' : 'none';
    }
  }

  function collectOntologyLabels(node) {
    const labels = [node.label];
    (node.children || []).forEach((child) => {
      labels.push(...collectOntologyLabels(child));
    });
    return labels;
  }

  function indexOntologyNode(node) {
    ontologyDescendantsByLabel.set(node.label, collectOntologyLabels(node));
    (node.children || []).forEach(indexOntologyNode);
  }

  function getFilterMatchValues(section, selectedValues) {
    if (section.key !== 'keywords') return selectedValues;

    return [
      ...new Set(
        selectedValues.flatMap((selectedValue) => ontologyDescendantsByLabel.get(selectedValue) || [selectedValue]),
      ),
    ];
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
      checkbox.addEventListener('change', function () {
        if (this.checked) setFilterSectionExpanded('keywords', true);
        updateResults();
      });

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
      tree.forEach(indexOntologyNode);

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
  const checkboxes = form.querySelectorAll('input[type="checkbox"]');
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

  function showDeletionFeedback({ kind, message }) {
    const toast = document.getElementById('catalogDeleteToast');
    toast.setAttribute('role', kind === 'success' ? 'status' : 'alert');
    toast.setAttribute('aria-live', kind === 'success' ? 'polite' : 'assertive');
    toast.classList.toggle('border-primary', kind === 'success');
    toast.classList.toggle('border-warning', kind === 'partial');
    toast.classList.toggle('border-danger', kind === 'error');
    document.getElementById('catalogDeleteFeedbackHeading').textContent =
      kind === 'success'
        ? 'Record deleted successfully'
        : kind === 'partial'
          ? 'Search cleanup needs attention'
          : 'Record could not be deleted';
    document.getElementById('catalogDeleteFeedbackMessage').textContent = message;
    bootstrap.Toast.getOrCreateInstance(toast, { autohide: false }).show();
  }

  function openDeleteConfirmation(button) {
    if (!deleteModal || deletionInProgress || deleteModalElement.classList.contains('show')) return;
    // Capture one record now, so later result updates cannot change the target.
    pendingDeletion = {
      id: button.dataset.itemId,
      title: button.dataset.itemTitle,
      platform: button.dataset.itemPlatform,
    };
    deleteOpener = button.closest('.dropdown').querySelector('.catalog-row-actions-toggle');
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
    document.getElementById('catalogDeleteButtonLabel').textContent = busy ? 'Deleting…' : 'Delete record';
  }

  function removeDeletedRecord(id) {
    deletedRecordIds.add(id);
    allItems = allItems.filter((item) => String(item.id) !== id);
    window.allItems = allItems;
    searchResults = searchResults.filter((item) => String(item.id) !== id);
    const filtered = filterItems();
    currentItems = [...filtered];
    window.currentItems = [...filtered];
    currentPage = Math.max(1, Math.min(currentPage, Math.ceil(filtered.length / ITEMS_PER_PAGE)));
    renderTable(filtered, currentPage);
    renderPagination(filtered.length);
  }

  async function deleteCatalogRow() {
    if (deletionInProgress || !pendingDeletion) return;
    const { id, title } = pendingDeletion;
    deletionInProgress = true;
    setDeletionBusy(true);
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
      deletionInProgress = false;
      setDeletionBusy(false);
      deleteModal.hide();
    }
  }

  if (deleteModal) {
    deleteConfirmButton.addEventListener('click', () => {
      void deleteCatalogRow();
    });
    deleteModalElement.addEventListener('shown.bs.modal', () => document.getElementById('catalogDeleteCancel').focus());
    deleteModalElement.addEventListener('hide.bs.modal', (event) => {
      if (deletionInProgress) event.preventDefault();
    });
    deleteModalElement.addEventListener('hidden.bs.modal', () => {
      pendingDeletion = null;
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

  function filterItems() {
    const selectedFilters = getSelectedFilterValues();

    let filteredItems = searchResults;

    (window.filterSections || []).forEach((section) => {
      const selectedValues = getFilterMatchValues(section, selectedFilters[section.key] || []);
      if (selectedValues.length === 0) return;

      const itemField = section.key === 'tools' ? 'platform_name' : section.key;
      filteredItems = filteredItems.filter((item) => {
        const itemValues = parseFieldValues(item[itemField]);
        return selectedValues.some((selectedValue) => itemValues.includes(selectedValue));
      });
    });

    if (activeKeyword) {
      const target = activeKeyword.trim().toLowerCase();
      filteredItems = filteredItems.filter((item) => {
        const kws = parseKeywords(item.keywords).map((k) => k.trim().toLowerCase());
        return kws.includes(target);
      });
    }

    return filteredItems;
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
      cell.colSpan = rowActionsTemplate ? 7 : 6;
      cell.style.textAlign = 'center';
      cell.textContent = 'No results found.';
      tableBody.append(row);
      if (recordCountEl) recordCountEl.textContent = 'Showing 0 results';
      return;
    }

    const start = (page - 1) * ITEMS_PER_PAGE;
    const paginatedItems = items.slice(start, start + ITEMS_PER_PAGE);
    const fragment = document.createDocumentFragment();
    paginatedItems.forEach((item, index) => {
      const row = document.createElement('tr');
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
  }

  function renderPagination(totalItems) {
    updateURL(true);
    paginationContainer.replaceChildren();
    const totalPages = Math.ceil(totalItems / ITEMS_PER_PAGE);
    if (totalPages <= 1) return;

    const ul = document.createElement('ul');
    ul.className = 'pagination-list';

    if (currentPage > 1) {
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.href = '#';
      a.innerText = '< Previous';
      a.className = 'pagination-btn';
      a.addEventListener('click', (e) => {
        e.preventDefault();
        currentPage--;
        const filtered = filterItems();
        renderTable(filtered, currentPage);
        renderPagination(filtered.length);
      });
      li.appendChild(a);
      ul.appendChild(li);
    }

    let startPage = Math.max(1, currentPage - 2);
    let endPage = Math.min(totalPages, currentPage + 2);

    for (let i = startPage; i <= endPage; i++) {
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.href = '#';
      a.innerText = i;
      a.className = currentPage === i ? 'active' : '';
      a.addEventListener('click', (e) => {
        e.preventDefault();
        currentPage = i;
        const filtered = filterItems();
        renderTable(filtered, currentPage);
        renderPagination(filtered.length);
      });
      li.appendChild(a);
      ul.appendChild(li);
    }

    if (currentPage < totalPages) {
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.href = '#';
      a.innerText = 'Next >';
      a.className = 'pagination-btn';
      a.addEventListener('click', (e) => {
        e.preventDefault();
        currentPage++;
        const filtered = filterItems();
        renderTable(filtered, currentPage);
        renderPagination(filtered.length);
      });
      li.appendChild(a);
      ul.appendChild(li);
    }

    paginationContainer.appendChild(ul);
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

  function updateResults(preservePage = false) {
    if (!preservePage) currentPage = 1;
    const filtered = filterItems();
    currentPage = Math.max(1, Math.min(currentPage, Math.ceil(filtered.length / ITEMS_PER_PAGE) || 1));
    currentItems = [...filtered];
    window.currentItems = [...filtered];
    renderTable(filtered, currentPage);
    updateURL(preservePage);
    renderPagination(filtered.length);
  }

  document.querySelectorAll('[data-filter-toggle]').forEach((toggle) => {
    toggle.addEventListener('click', function () {
      const key = this.dataset.filterToggle;
      const isExpanded = this.getAttribute('aria-expanded') === 'true';
      setFilterSectionExpanded(key, !isExpanded);
    });
  });

  checkboxes.forEach((checkbox) => {
    if (checkbox.dataset.filterOption) {
      checkbox.addEventListener('change', function () {
        const key = this.dataset.filterOption;
        const selectedCount = document.querySelectorAll(`[data-filter-option="${key}"]:checked`).length;
        if (selectedCount > 0) {
          setFilterSectionExpanded(key, true);
        }
        updateResults();
      });
      return;
    }

    checkbox.addEventListener('change', function () {
      updateResults();
    });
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

  const debouncedSearch = debounce(async (query, preservePage = false) => {
    if (!query) {
      searchResults = [...allItems];
      updateResults(preservePage);
      return;
    }

    try {
      const response = await fetch(`/search/results?terms=${encodeURIComponent(query)}`);
      if (!response.ok) throw new Error('Network response was not ok');
      const data = await response.json();
      searchResults = (data.results || []).filter((item) => !deletedRecordIds.has(String(item.id)));
      updateResults(preservePage);
    } catch (error) {
      console.error('There has been a problem with your fetch operation:', error);
    }
  }, 300);

  searchInput.addEventListener('input', (e) => {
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

  const initialQuery = new URLSearchParams(window.location.search).get('query');
  if (initialQuery) {
    debouncedSearch(initialQuery, true);
  } else {
    updateResults(true);
  }
});
