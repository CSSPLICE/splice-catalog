import React, { useEffect, useRef } from 'react';
import { Icon } from '@adminjs/design-system';

export default function CatalogDeleteConfirmation({ target, busy, onCancel, onConfirm }) {
  const dialog = useRef(null);
  const cancel = useRef(null);
  useEffect(() => {
    dialog.current.showModal();
    cancel.current.focus();
    return () => dialog.current?.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="splice-admin-delete-modal"
      aria-labelledby="splice-delete-heading"
      aria-describedby="splice-delete-warning"
      aria-modal="true"
      aria-busy={busy}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onCancel();
      }}
      onClick={(event) => {
        if (event.target === dialog.current && !busy) onCancel();
      }}
    >
      <header>
        <h2 id="splice-delete-heading">Delete catalog record?</h2>
        <button type="button" aria-label="Close confirmation" onClick={onCancel} disabled={busy}>
          <Icon icon="X" />
        </button>
      </header>
      <div className="splice-admin-delete-body">
        <p className="splice-admin-delete-title">{target.title}</p>
        <p className="splice-admin-delete-id">Record ID: {target.id}</p>
        {target.platform && <p className="splice-admin-delete-platform">{target.platform}</p>}
        <p id="splice-delete-warning">{target.warning}</p>
      </div>
      <footer>
        <button ref={cancel} type="button" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
        <button
          type="button"
          className="splice-admin-delete-confirm"
          onClick={onConfirm}
          disabled={busy}
          aria-busy={busy}
        >
          {busy && <span className="splice-admin-delete-spinner" aria-hidden="true" />}
          <span role="status">{busy ? 'Deleting...' : 'Delete 1 record'}</span>
        </button>
      </footer>
    </dialog>
  );
}
