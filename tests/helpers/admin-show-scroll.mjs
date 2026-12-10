import assert from 'node:assert/strict';

export const scrollGeometry = () => {
  const content = document.querySelector('[data-css="app-content"]');
  const page = document.querySelector('.splice-admin-resource-page');
  const sidebar = document.querySelector('[data-css="sidebar"]');
  const rect = (node) => {
    const bounds = node.getBoundingClientRect();
    return { top: bounds.top, bottom: bounds.bottom, height: bounds.height };
  };
  const cards = [...page.querySelectorAll('.splice-admin-details-card, .splice-admin-form-card')];
  let padding = parseFloat(getComputedStyle(page).paddingBottom);
  for (let node = page.parentElement; node && node !== content; node = node.parentElement) {
    const style = getComputedStyle(node);
    padding += parseFloat(style.paddingBottom) + parseFloat(style.marginBottom);
  }
  return {
    viewport: innerHeight,
    documentHeight: document.scrollingElement.scrollHeight,
    documentTop: document.scrollingElement.scrollTop,
    content: {
      ...rect(content),
      client: content.clientHeight,
      scroll: content.scrollHeight,
      scrollTop: content.scrollTop,
      overflow: getComputedStyle(content).overflowY,
    },
    page: rect(page),
    sidebar: rect(sidebar),
    allowedTail: padding,
    lastCardBottom: Math.max(...cards.map((node) => node.getBoundingClientRect().bottom)),
    status: [...document.querySelectorAll('.splice-content-url-status')].map((node) => ({
      ...rect(node),
      positionedLocally: node.offsetParent?.classList.contains('splice-content-url'),
      parent: node.offsetParent?.getAttribute('data-css') || node.offsetParent?.tagName,
    })),
  };
};

/** Check the existing scroll owner, not an imposed document height or hidden global overflow. */
export async function checkAdminShowScroll(page) {
  const initial = await page.evaluate(scrollGeometry);
  assert.ok(initial.documentHeight <= initial.viewport + 1, `No secondary document scroll: ${JSON.stringify(initial)}`);
  assert.ok(
    initial.status.every((status) => status.positionedLocally),
    'Copy feedback belongs to its URL container',
  );
  assert.ok(Math.abs(initial.content.height - initial.viewport) <= 1);
  await page.evaluate(() => {
    document.querySelector('[data-css="app-content"]').scrollTop = 1e7;
    window.scrollTo(0, 1e7);
  });
  const end = await page.evaluate(scrollGeometry);
  assert.equal(end.documentTop, 0);
  assert.ok(end.documentHeight <= end.viewport + 1);
  assert.ok(Math.abs(end.sidebar.top - initial.sidebar.top) <= 1, 'Sidebar does not move with content scroll');
  if (end.content.scroll > end.content.client + 1) {
    assert.ok(Math.abs(end.content.scrollTop - (end.content.scroll - end.content.client)) <= 1);
    const gap = end.content.bottom - end.lastCardBottom;
    assert.ok(
      gap >= -1 && gap <= end.allowedTail + 2,
      `Scrolling ends at real content plus existing padding: ${JSON.stringify(end)}`,
    );
    await page.mouse.move(Math.min(page.viewport().width - 20, 600), page.viewport().height - 30);
    await page.mouse.wheel({ deltaY: 2000 });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(
      await page.evaluate(() => document.scrollingElement.scrollTop),
      0,
      'Wheel at content end cannot scroll into blank document',
    );
  }
  await page.evaluate(() => {
    document.querySelector('[data-css="app-content"]').scrollTop = 0;
    window.scrollTo(0, 0);
  });
  return { initial, end };
}
