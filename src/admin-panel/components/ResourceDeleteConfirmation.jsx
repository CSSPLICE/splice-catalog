import React, { useEffect, useId, useRef } from 'react';
import { Icon } from '@adminjs/design-system';
import { ResourceState } from './ResourcePresentation';

/** Native dialog supplies focus trapping and inert background; restore focus without scrolling. */
export default function ResourceDeleteConfirmation({
  title,
  warning,
  busy,
  loading,
  error,
  result,
  onCancel,
  onConfirm,
  confirmLabel,
  opener,
  children,
  wide = false,
}) {
  const dialog = useRef(null),
    cancel = useRef(null),
    id = useId();
  useEffect(() => {
    const active = document.activeElement;
    const previous = opener?.current || active?.closest('details')?.querySelector('summary') || active;
    const node = dialog.current;
    node.showModal();
    cancel.current.focus({ preventScroll: true });
    return () => {
      node.close();
      if (previous?.isConnected && previous !== document.body) previous.focus({ preventScroll: true });
      else
        document
          .querySelector('.splice-admin-list-heading h1, .splice-admin-resource-page h1')
          ?.focus({ preventScroll: true });
    };
  }, [opener]);
  return (
    <dialog
      ref={dialog}
      className={`splice-admin-delete-modal splice-admin-resource-confirmation${wide ? ' splice-admin-resource-confirmation-wide' : ''}`}
      aria-labelledby={`${id}-heading`}
      aria-describedby={`${id}-warning`}
      aria-busy={busy || loading}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onCancel();
      }}
    >
      <header>
        <h2 id={`${id}-heading`}>{title}</h2>
        <button type="button" aria-label="Close confirmation" onClick={onCancel} disabled={busy}>
          <Icon icon="X" />
        </button>
      </header>
      <div className="splice-admin-delete-body">
        <p id={`${id}-warning`}>{warning}</p>
        {loading && <ResourceState>Loading selected records…</ResourceState>}
        {children}
        {error && <ResourceState error>{error}</ResourceState>}
        {result && <ResourceState error={result.error}>{result.message}</ResourceState>}
      </div>
      <footer>
        <button ref={cancel} type="button" onClick={onCancel} disabled={busy}>
          {result ? 'Close and refresh' : 'Cancel'}
        </button>
        <button
          type="button"
          className="splice-admin-delete-confirm"
          disabled={busy || loading || !!error || !!result}
          onClick={onConfirm}
          aria-busy={busy}
        >
          {busy ? 'Deleting…' : confirmLabel}
        </button>
      </footer>
    </dialog>
  );
}
