import React from 'react';
import { ActionButton } from 'adminjs';
import { aliasStatus, aliasText } from './searchAliases';
import ResourceTimestamp from './ResourceTimestamp';

export default function SearchAliasListValue({ record, property, resource }) {
  const value = record.params[property.path];
  if (property.path === 'is_active') {
    const status = aliasStatus(value);
    const raw = JSON.stringify(value) ?? 'not recorded';
    return (
      <span
        className={`splice-admin-alias-status splice-admin-alias-status-${status.tone}`}
        title={`Stored status: ${raw}`}
        aria-label={`${status.label}; stored status: ${raw}`}
      >
        <span aria-hidden="true" className="splice-admin-alias-status-dot" />
        {status.label}
      </span>
    );
  }
  if (property.path === 'created_at' || property.path === 'updated_at') return <ResourceTimestamp value={value} />;
  const text = aliasText(value);
  const show = record.recordActions.find(({ name }) => name === 'show');
  if (property.path === 'term' && show)
    return (
      <ActionButton action={show} resourceId={resource.id} recordId={record.id}>
        <a className="splice-admin-list-value" title={text}>
          {text}
        </a>
      </ActionButton>
    );
  return (
    <span className={`splice-admin-list-value${property.path === 'id' ? ' splice-admin-list-id' : ''}`} title={text}>
      {text}
    </span>
  );
}
