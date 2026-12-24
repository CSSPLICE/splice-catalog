import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { Icon } from '@adminjs/design-system';
import { RecordDetailsCard, ResourceState } from './ResourcePresentation';
import { bundleRecordPath, bundleRequest } from './bundleAdmin';

const reasons = {
  missing: 'Unresolved — target not found',
  'wrong-level': 'Wrong level',
  ambiguous: 'Ambiguous catalog reference',
  'unknown-parent-type': 'Unrecognized parent type',
  'self-reference': 'Self-reference',
  unresolved: 'Awaiting reconciliation',
};

function targetPath(target) {
  return target.catalog === 'SLCBundle'
    ? bundleRecordPath(target.id)
    : `/admin/resources/slc_item_catalog/records/${encodeURIComponent(target.id)}/show`;
}

function MembershipTarget({ entry }) {
  const { target, persistentID, expectedCatalog, issue, candidates } = entry;
  return (
    <div className="splice-bundle-member-target">
      {target ? (
        <Link to={targetPath(target)}>{target.title || target.persistentID}</Link>
      ) : (
        <strong>{reasons[issue] || 'Unresolved'}</strong>
      )}
      <span>{persistentID}</span>
      <span>{target ? `${target.catalog} · Resolved` : expectedCatalog ? `Expected ${expectedCatalog}` : 'Catalog undetermined'}</span>
      {!target &&
        candidates?.map((candidate) => (
          <span key={candidate.catalog}>
            {candidate.catalog} · {candidate.title || candidate.persistentID}
          </span>
        ))}
    </div>
  );
}

export function BundleContains({ entries, onMove, onRemove, disabled = false }) {
  if (!entries.length) return <p>No direct memberships.</p>;
  return (
    <ol className="splice-bundle-members">
      {entries.map((entry, index) => (
        <li key={entry.position}>
          <MembershipTarget entry={entry} />
          {onMove && (
            <div className="splice-bundle-member-actions">
              <button
                type="button"
                aria-label={`Move member ${index + 1} up`}
                disabled={disabled || index === 0}
                onClick={() => onMove(index, -1)}
              >
                <Icon icon="ChevronUp" />
              </button>
              <button
                type="button"
                aria-label={`Move member ${index + 1} down`}
                disabled={disabled || index === entries.length - 1}
                onClick={() => onMove(index, 1)}
              >
                <Icon icon="ChevronDown" />
              </button>
              <button
                type="button"
                aria-label={`Remove member ${index + 1}`}
                disabled={disabled}
                onClick={() => onRemove(entry.position)}
              >
                <Icon icon="Trash2" />
              </button>
            </div>
          )}
        </li>
      ))}
    </ol>
  );
}

export function BundleParents({ parents }) {
  if (!parents.length) return <p>No immediate parents.</p>;
  return (
    <ul className="splice-bundle-members">
      {parents.map((parent) => (
        <li key={parent.id}>
          <div className="splice-bundle-member-target">
            <Link to={bundleRecordPath(parent.id)}>{parent.title}</Link>
            <span>{parent.persistentID}</span>
            {parent.type && <span>{parent.type}</span>}
          </div>
        </li>
      ))}
    </ul>
  );
}

export default function BundleMembershipEditor({ snapshot, onChange, onReload }) {
  const [id, setID] = useState('');
  const [lookup, setLookup] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [message, setMessage] = useState(null);
  const [stale, setStale] = useState(false);

  const submit = async (operation, values) => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const next = await bundleRequest(`/${snapshot.bundle.id}/memberships`, {
        operation,
        ...values,
        revision: snapshot.revision,
      });
      onChange({ ...snapshot, ...next });
      setMessage('Memberships saved.');
      if (operation === 'add') {
        setID('');
        setLookup(null);
      }
    } catch (error) {
      setError(
        error.status
          ? error.message
          : 'The membership change could not be confirmed. Reload to check the current order.',
      );
      setStale(!error.status || error.status === 409);
    } finally {
      setBusy(false);
    }
  };
  const search = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setMessage(null);
    setLookup(null);
    try {
      const query = new URLSearchParams({ persistentID: id });
      setLookup(await bundleRequest(`/${snapshot.bundle.id}/lookup?${query}`));
    } catch (error) {
      setError(error.message);
    } finally {
      setBusy(false);
    }
  };
  const move = (index, offset) => {
    const positions = snapshot.contains.map(({ position }) => position);
    const [position] = positions.splice(index, 1);
    positions.splice(index + offset, 0, position);
    void submit('reorder', { positions });
  };
  const reload = async () => {
    setBusy(true);
    try {
      await onReload();
      setLookup(null);
      setStale(false);
      setError(null);
    } catch (error) {
      setError(error.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <RecordDetailsCard title="Membership editor" icon="Layers" details={false} data-section="membership-editor">
      <BundleContains
        entries={snapshot.contains}
        disabled={busy || stale}
        onMove={move}
        onRemove={(position) => void submit('remove', { position })}
      />
      <form className="splice-bundle-lookup" onSubmit={search}>
        <label htmlFor="bundle-child-id">Child persistent ID</label>
        <div>
          <input
            id="bundle-child-id"
            value={id}
            onChange={(event) => {
              setID(event.target.value);
              setLookup(null);
            }}
            disabled={busy || stale}
          />
          <button type="submit" disabled={!id || busy || stale}>
            Look up
          </button>
        </div>
      </form>
      {lookup && (
        <div className="splice-bundle-lookup-result">
          <MembershipTarget entry={lookup} />
          <button type="button" disabled={busy || stale} onClick={() => void submit('add', { persistentID: id })}>
            {lookup.target ? 'Add membership' : 'Add declaration'}
          </button>
        </div>
      )}
      {error && <ResourceState error>{error}</ResourceState>}
      {message && <ResourceState>{message}</ResourceState>}
      {stale && (
        <button type="button" disabled={busy} onClick={() => void reload()}>
          Reload memberships
        </button>
      )}
    </RecordDetailsCard>
  );
}
