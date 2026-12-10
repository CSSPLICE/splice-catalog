/* Display only: callers retain their original confirmed IDs and mutation state. */
window.catalogDeletePresentation = {
  deleteLabel(count) {
    return `Delete ${count} ${count === 1 ? 'record' : 'records'}`;
  },
  renderRecords(ids, records = []) {
    const details = document.getElementById('catalogSelectedRecords');
    const names = new Map();
    for (const record of records) {
      const name = [record.title, record.platform_name].find((value) => typeof value === 'string' && value.trim());
      if (name) names.set(String(record.id), name.trim());
    }
    const fragment = document.createDocumentFragment();
    for (const id of ids) {
      const entry = document.createElement('li');
      const name = names.get(String(id));
      entry.textContent = name ? `${name} — ID: ${id}` : `ID: ${id}`;
      fragment.append(entry);
    }
    document.getElementById('catalogSelectedRecordsList').replaceChildren(fragment);
    document.getElementById('catalogSelectedRecordsLabel').textContent = `View selected records (${ids.length})`;
    details.open = false;
    details.hidden = !ids.length;
    return ids.length === 1 ? names.get(String(ids[0])) : undefined;
  },
};
