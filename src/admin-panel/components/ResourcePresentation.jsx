import React from 'react';
import { Breadcrumbs } from 'adminjs';
import { Icon } from '@adminjs/design-system';

export function ResourcePage({ resource, action, title, description, actions, children }) {
  return (
    <section className="splice-admin-resource-page">
      <Breadcrumbs resource={resource} actionName={action.name} />
      <header className="splice-admin-list-heading">
        <div>
          <h1 tabIndex={-1}>{title}</h1>
          <p>{description}</p>
        </div>
        <div className="splice-admin-list-actions">{actions}</div>
      </header>
      {children}
    </section>
  );
}
export function RecordDetailsCard({ children, title = 'Details', icon = 'Layers', details = true, ...cardProps }) {
  return (
    <article {...cardProps} className="splice-admin-details-card">
      <h2>
        <Icon icon={icon} />
        {title}
      </h2>
      {details ? <dl>{children}</dl> : children}
    </article>
  );
}
export function ResourceState({ children, error = false }) {
  return (
    <p className={`splice-admin-resource-state${error ? ' is-error' : ''}`} role={error ? 'alert' : 'status'}>
      {children}
    </p>
  );
}
export function FormActions({ busy, onCancel, label, submitTag, locked = false }) {
  return (
    <footer className="splice-admin-form-actions">
      <button type="button" disabled={busy} onClick={onCancel}>
        Cancel
      </button>
      <button
        type="submit"
        className="splice-admin-primary-button"
        data-css={submitTag}
        disabled={busy || locked}
        aria-busy={busy}
      >
        {busy ? 'Saving…' : label}
      </button>
    </footer>
  );
}
export function ResourceFormCard({ onSubmit, busy, children, tag, actions }) {
  return (
    <form onSubmit={onSubmit} className="splice-admin-form-card" data-css={tag} aria-busy={busy}>
      <fieldset disabled={busy}>{children}</fieldset>
      {actions}
    </form>
  );
}
