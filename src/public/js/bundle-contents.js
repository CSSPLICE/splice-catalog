(() => {
  const tree = document.querySelector('[data-bundle-tree]');
  if (!tree) return;

  const trail = JSON.parse(tree.dataset.bundleTrail).map(({ href }) => href);
  const demo = tree.dataset.bundleDemo === 'true';
  const origin = trail.at(-1);
  const locationURL = new URL(location.href);
  const incomingView = locationURL.searchParams.get('bundleView') || history.state?.bundleView;
  const viewKey = /^[a-f0-9-]{36}$/.test(incomingView)
    ? incomingView
    : Array.from(crypto.getRandomValues(new Uint8Array(18)), (value) => value.toString(16).padStart(2, '0')).join('');
  locationURL.searchParams.delete('bundleView');
  history.replaceState({ ...history.state, bundleView: viewKey }, '', locationURL);
  history.scrollRestoration = 'manual';

  const storagePrefix = 'splice:bundle-view:';
  const storageKey = storagePrefix + viewKey;
  const storedContext = trail.join('|');
  const maxAge = 24 * 60 * 60 * 1000;
  const branches = new WeakMap();
  const expandAll = document.getElementById('bundleExpandAll');
  const collapseAll = document.getElementById('bundleCollapseAll');
  const status = document.getElementById('bundleTreeStatus');
  let nextID = 0;
  let operation = 0;
  let restoring = true;
  let pendingSave;

  function readState() {
    try {
      const states = Object.keys(localStorage)
        .filter((key) => key.startsWith(storagePrefix))
        .map((key) => ({
          key,
          value: JSON.parse(localStorage.getItem(key)),
        }));
      const recent = states
        .filter(({ value }) => Date.now() - value?.savedAt < maxAge)
        .sort((a, b) => b.value.savedAt - a.value.savedAt)
        .slice(0, 30);
      for (const state of states) if (!recent.includes(state)) localStorage.removeItem(state.key);
      const saved = recent.find(({ key }) => key === storageKey)?.value;
      if (saved?.context === storedContext && Array.isArray(saved.expanded) && Number.isFinite(saved.scrollY))
        return saved;
    } catch {
      // Browser storage can be unavailable. Context links still work without visual restoration.
    }
    return null;
  }

  function save() {
    if (restoring) return;
    clearTimeout(pendingSave);
    try {
      const expanded = [...tree.querySelectorAll('[aria-expanded="true"][data-bundle-contents]')]
        .filter((toggle) => !toggle.closest('[hidden]'))
        .map((toggle) => branches.get(toggle).key);
      localStorage.setItem(
        storageKey,
        JSON.stringify({
          context: storedContext,
          savedAt: Date.now(),
          expanded,
          scrollY: window.scrollY,
        }),
      );
    } catch {
      // The tree works without browser storage.
    }
  }

  function addReturnContext(address, sourceTrail, viewParam = 'bundleView') {
    address.searchParams.delete('bundleTrail');
    for (const ancestor of sourceTrail) address.searchParams.append('bundleTrail', ancestor);
    address.searchParams.set('bundleOrigin', origin);
    address.searchParams.set(viewParam, viewKey);
  }

  function registerCompanions(links, sourceTrail) {
    for (const link of links) {
      const address = new URL(link.href);
      addReturnContext(address, sourceTrail, 'bundleReturnView');
      link.href = address.pathname + address.search;
    }
  }

  function register(scope, parentTrail, parentKey) {
    const nodes = scope.querySelectorAll(':scope > .bundle-contents-list > .bundle-contents-node');
    nodes.forEach((node, index) => {
      const link = node.querySelector(':scope > .bundle-contents-entry [data-bundle-link]');
      const path = new URL(link.href).pathname;
      const nextTrail = [...parentTrail, path];
      const address = new URL(link.href);
      const resource = node.classList.contains('bundle-contents-resource');
      if (resource) {
        addReturnContext(address, parentTrail);
      } else if (!demo) {
        addReturnContext(address, nextTrail, 'bundleReturnView');
      } else {
        address.searchParams.delete('bundleTrail');
        for (const ancestor of nextTrail) address.searchParams.append('bundleTrail', ancestor);
        registerCompanions(
          node.querySelectorAll(':scope > [data-bundle-related] [data-bundle-companion-link]'),
          nextTrail,
        );
      }
      link.href = address.pathname + address.search;
      const newTab = node.querySelector(':scope > .bundle-contents-entry > [data-bundle-new-tab]');
      if (newTab) newTab.href = link.getAttribute('href');

      const toggle = node.querySelector(':scope > .bundle-contents-entry > button[data-bundle-contents]');
      if (!toggle) return;
      const children = node.querySelector(':scope > .bundle-contents-children');
      children.id = 'bundle-contents-branch-' + ++nextID;
      toggle.setAttribute('aria-controls', children.id);
      branches.set(toggle, { children, trail: nextTrail, key: parentKey + '/' + index + ':' + path });
    });
  }

  function setExpanded(toggle, expanded) {
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.setAttribute('aria-label', (expanded ? 'Collapse ' : 'Expand ') + toggle.dataset.bundleTitle);
    branches.get(toggle).children.hidden = !expanded;
  }

  function close(toggle) {
    const branch = branches.get(toggle);
    setExpanded(toggle, false);
    for (const nested of branch.children.querySelectorAll('[aria-expanded="true"][data-bundle-contents]')) {
      setExpanded(nested, false);
    }
  }

  function open(toggle) {
    const branch = branches.get(toggle);
    const { children } = branch;
    setExpanded(toggle, true);
    if (branch.loading) return branch.loading;

    children.setAttribute('aria-busy', 'true');
    children.textContent = 'Loading contents…';
    branch.loading = (async () => {
      try {
        const response = await fetch(toggle.dataset.bundleContents, { mode: 'same-origin' });
        if (!response.ok) throw new Error('Contents unavailable');
        children.innerHTML = await response.text();
        register(children, branch.trail, branch.key);
        return true;
      } catch {
        children.textContent = 'Contents could not load. Collapse and reopen to try again.';
        branch.loading = null;
        return false;
      } finally {
        children.removeAttribute('aria-busy');
      }
    })();
    return branch.loading;
  }

  async function expandBranches(scope, include, currentOperation) {
    let complete = true;
    const toggles = [
      ...scope.querySelectorAll(':scope > .bundle-contents-list > li > .bundle-contents-entry > button'),
    ];
    // Load one branch at a time so a large textbook does not issue an unbounded burst of requests.
    for (const toggle of toggles) {
      if (currentOperation !== operation) return false;
      const branch = branches.get(toggle);
      if (!include(branch.key)) continue;
      const loaded = await open(toggle);
      if (!loaded || !(await expandBranches(branch.children, include, currentOperation))) complete = false;
    }
    return complete;
  }

  register(tree, trail, '');
  registerCompanions(tree.querySelectorAll(':scope > [data-bundle-related] [data-bundle-companion-link]'), trail);
  const saved = readState();
  const controls = document.querySelector('[data-bundle-tree-controls]');
  if (controls && tree.querySelector('[data-bundle-contents]')) controls.hidden = false;

  tree.addEventListener('click', async (event) => {
    const toggle = event.target.closest('button[data-bundle-contents]');
    if (!toggle) return;
    if (toggle.getAttribute('aria-expanded') === 'true') close(toggle);
    else {
      const loaded = await open(toggle);
      status.textContent = loaded ? '' : 'Contents could not load. Collapse and reopen to try again.';
    }
    save();
  });
  for (const eventName of ['click', 'auxclick', 'contextmenu']) {
    tree.addEventListener(eventName, (event) => {
      if (event.target.closest('a')) save();
    });
  }

  expandAll?.addEventListener('click', async () => {
    const currentOperation = ++operation;
    expandAll.disabled = true;
    status.textContent = 'Expanding contents…';
    const complete = await expandBranches(tree, () => true, currentOperation);
    if (currentOperation !== operation) return;
    expandAll.disabled = false;
    status.textContent = complete ? 'Finished expanding contents.' : 'Some contents could not load. Reopen those branches to try again.';
    save();
  });
  collapseAll?.addEventListener('click', () => {
    operation++;
    expandAll.disabled = false;
    for (const toggle of tree.querySelectorAll('[aria-expanded="true"][data-bundle-contents]')) close(toggle);
    status.textContent = 'Contents collapsed.';
    save();
  });

  window.addEventListener(
    'scroll',
    () => {
      if (restoring) return;
      clearTimeout(pendingSave);
      pendingSave = setTimeout(save, 120);
    },
    { passive: true },
  );
  window.addEventListener('pagehide', save);

  (async () => {
    if (saved) {
      const expanded = new Set(saved.expanded);
      await expandBranches(tree, (key) => expanded.has(key), operation);
      await new Promise((resolve) => requestAnimationFrame(resolve));
      window.scrollTo({ top: saved.scrollY, behavior: 'instant' });
    }
    restoring = false;
  })();
})();
