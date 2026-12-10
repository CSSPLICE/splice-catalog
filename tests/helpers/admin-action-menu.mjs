import assert from 'node:assert/strict';

/** Measure hit testing and layout, not only screenshots, at the scroll container's last row. */
export async function checkActionMenu({ page, selector = 'tbody tr:last-child summary', upward = false }) {
  await page.$eval(selector, (node) => node.scrollIntoView({ block: 'end', inline: 'end' }));
  const before = await page.$eval('.splice-admin-list-table', (node) => ({
    height: node.getBoundingClientRect().height,
    contentHeight: document.querySelector('[data-css="app-content"]').scrollHeight,
  }));
  await page.focus(selector);
  await page.keyboard.press('Enter');
  await page.waitForSelector('.splice-admin-row-action-links:popover-open');
  const measured = await page.$eval('.splice-admin-row-action-links:popover-open', (node) => {
    const bounds = node.getBoundingClientRect();
    const actions = [...node.querySelectorAll('a, button')];
    return {
      placement: node.dataset.placement,
      left: bounds.left,
      right: bounds.right,
      top: bounds.top,
      bottom: bounds.bottom,
      viewportHeight: innerHeight,
      viewportWidth: innerWidth,
      items: actions.map((item) => {
        const rect = item.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return { text: item.textContent.trim(), hit: item.contains(hit), top: rect.top, bottom: rect.bottom };
      }),
      height: document.querySelector('.splice-admin-list-table').getBoundingClientRect().height,
      contentHeight: document.querySelector('[data-css="app-content"]').scrollHeight,
    };
  });
  assert.ok(measured.left >= 0 && measured.right <= measured.viewportWidth);
  assert.ok(measured.top >= 0 && measured.bottom <= measured.viewportHeight);
  assert.ok(
    measured.items.every((item) => item.hit),
    JSON.stringify(measured),
  );
  assert.equal(measured.items.at(-1).text, 'Delete');
  assert.equal(measured.height, before.height, 'opening never adds table space');
  assert.equal(measured.contentHeight, before.contentHeight, 'opening never adds scroll space');
  if (upward) assert.equal(measured.placement, 'up', JSON.stringify(measured));
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => document.activeElement.tagName), 'SUMMARY');
  assert.equal(await page.$('.splice-admin-row-action-links:popover-open'), null);
  return measured;
}
