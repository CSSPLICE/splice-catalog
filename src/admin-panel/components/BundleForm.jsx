import React, { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { FormActions, ResourceFormCard, ResourcePage, ResourceState, RecordDetailsCard } from './ResourcePresentation';
import BundleMembershipEditor, { BundleParents } from './BundleMemberships';
import { bundleListPath, bundleRecordPath, bundleRequest } from './bundleAdmin';

const fieldGroups = [
  [
    'Bundle details',
    [
      ['persistentID', 'Persistent ID'],
      ['title', 'Title'],
      ['type', 'Type'],
      ['platform_name', 'Platform name'],
      ['url', 'Bundle URL'],
      ['license', 'License URL'],
      ['description', 'Description', 'text'],
    ],
  ],
  [
    'Metadata',
    [
      ['author', 'Authors', 'list'],
      ['institution', 'Institutions', 'list'],
      ['keywords', 'Keywords', 'list'],
      ['features', 'Features', 'list'],
      ['programming_language', 'Programming languages', 'list'],
      ['natural_language', 'Natural languages', 'list'],
    ],
  ],
];

export function BundleFindings({ findings }) {
  if (!findings.length) return null;
  return (
    <ul className="splice-bundle-findings" aria-label="Validation findings">
      {findings.map((finding, index) => {
        const tone = finding.severity.endsWith('warning') ? 'warning' : finding.severity;
        return (
          <li key={index}>
            <span className={`splice-admin-finding-severity splice-admin-finding-${tone}`}>
              {finding.severity.replace('-', ' ')}
            </span>{' '}
            <strong>{finding.property}</strong> · {finding.message}
          </li>
        );
      })}
    </ul>
  );
}

export default function BundleForm({ resource, action, record }) {
  const editing = action.name === 'edit';
  const navigate = useNavigate();
  const returnTo = new URLSearchParams(useLocation().search).get('returnTo');
  const publicCatalog = editing && /^\/bundlecatalog\/(?:\?[^#]*)?$/.test(returnTo || '') ? returnTo : null;
  const [stored, setStored] = useState(null);
  const [input, setInput] = useState({});
  const [findings, setFindings] = useState([]);
  const [message, setMessage] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [locked, setLocked] = useState(false);
  const [savedID, setSavedID] = useState(null);
  const reload = async () => {
    const fresh = await bundleRequest(`/${record.id}`);
    setStored(fresh);
    return fresh;
  };
  useEffect(() => {
    if (!editing) return;
    let active = true;
    bundleRequest(`/${record.id}`)
      .then((data) => {
        if (active) setStored(data);
      })
      .catch((error) => {
        if (active) setError(error.message);
      });
    return () => {
      active = false;
    };
  }, [editing, record?.id]);

  const cancel = () => {
    if (publicCatalog) window.location.assign(publicCatalog);
    else navigate(editing ? bundleRecordPath(record.id) : bundleListPath);
  };
  const field = ([key, label, mode]) => {
    const value = stored?.bundle?.[key];
    const text = input[key] ?? (Array.isArray(value) ? value.join('\n') : (value ?? ''));
    const props = {
      id: `bundle-field-${key}`,
      name: key,
      value: text,
      readOnly: editing && key === 'persistentID',
      'aria-invalid': findings.some((finding) => finding.severity === 'error' && finding.property === key) || undefined,
      onChange: (event) => setInput({ ...input, [key]: event.target.value }),
    };
    return (
      <div
        className={`splice-bundle-field${['persistentID', 'description', 'contains'].includes(key) ? ' splice-bundle-field-full' : ''}`}
        key={key}
      >
        <label htmlFor={props.id}>
          {label}
          {mode === 'list' && ' (one per line)'}
        </label>
        {mode || key === 'persistentID' ? (
          <textarea {...props} rows={mode ? 3 : 1} />
        ) : (
          <input type="text" {...props} />
        )}
      </div>
    );
  };
  const save = async (event) => {
    event.preventDefault();
    if (busy || locked || (editing && !stored)) return;
    setBusy(true);
    setFindings([]);
    setError(null);
    setMessage(null);
    try {
      const lists = new Set(
        fieldGroups.flatMap(([, fields]) => fields.filter(([, , mode]) => mode === 'list').map(([key]) => key)),
      );
      lists.add('contains');
      const metadata = Object.fromEntries(
        Object.entries(input).map(([key, value]) => [
          key,
          lists.has(key) ? (value ? value.split('\n').filter((line) => line !== '') : []) : value,
        ]),
      );
      const response = await bundleRequest(editing ? `/${record.id}/edit` : '/', {
        metadata,
        ...(editing ? { revision: stored.revision } : {}),
      });
      if (!response.findings.length) {
        if (publicCatalog) return window.location.assign(publicCatalog);
        return navigate(bundleRecordPath(response.id));
      }
      setFindings(response.findings);
      setMessage('Bundle saved.');
      setSavedID(response.id);
      setInput({});
      if (editing) {
        try {
          await reload();
        } catch {
          setError('The Bundle was saved. Open its detail page to refresh the editor.');
          setLocked(true);
        }
      } else setLocked(true);
    } catch (error) {
      setFindings(error.findings || []);
      setError(
        error.status
          ? error.message
          : 'The save could not be confirmed. Open the Bundle list to check before trying again.',
      );
      if (!error.status || (error.status === 409 && editing)) setLocked(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <ResourcePage
      resource={resource}
      action={action}
      title={editing ? 'Edit Bundle' : 'Create Bundle'}
      description={editing ? stored?.bundle.title : 'Enter canonical Bundle metadata.'}
    >
      {editing && !stored ? (
        <ResourceState error={Boolean(error)}>{error || 'Loading Bundle…'}</ResourceState>
      ) : (
        <>
          <ResourceFormCard
            onSubmit={save}
            busy={busy || locked}
            tag="bundle-form"
            actions={
              <FormActions
                busy={busy}
                locked={locked}
                label={editing ? 'Save Changes' : 'Create Bundle'}
                onCancel={cancel}
              />
            }
          >
            {message && (
              <ResourceState>
                {message}{' '}
                {publicCatalog ? <a href={publicCatalog}>Return to Bundles Catalog</a> :
                  <Link to={bundleRecordPath(savedID)}>View Bundle</Link>}
              </ResourceState>
            )}
            {error && (
              <ResourceState error>
                {error}
                {locked && editing && (
                  <>
                    {' '}
                    <Link to={bundleRecordPath(record.id)}>View current Bundle</Link>
                  </>
                )}
              </ResourceState>
            )}
            <BundleFindings findings={findings} />
            {fieldGroups.map(([title, fields]) => (
              <section key={title} className="splice-content-form-section">
                <h2>{title}</h2>
                <div className="splice-content-form-fields">{fields.map(field)}</div>
              </section>
            ))}
            {!editing && (
              <section className="splice-content-form-section">
                <h2>Initial memberships</h2>
                <div className="splice-content-form-fields">{field(['contains', 'Child persistent IDs', 'list'])}</div>
              </section>
            )}
          </ResourceFormCard>
          {editing && (
            <div className="splice-bundle-editor-stack">
              <BundleMembershipEditor snapshot={stored} onChange={setStored} onReload={reload} />
              <RecordDetailsCard title="Appears in" details={false}>
                <BundleParents parents={stored.appearsIn} />
              </RecordDetailsCard>
            </div>
          )}
        </>
      )}
    </ResourcePage>
  );
}
