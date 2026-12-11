import React from 'react';
import { ActionButton } from 'adminjs';
import { Icon } from '@adminjs/design-system';
import { httpURL } from './CatalogRecordNavigation';
import ValidationJobListValue from './ValidationJobListValue';
import ValidationConstraintListValue from './ValidationConstraintListValue';
import { isValidationConstraintList } from './validationConstraints';
import SearchAliasListValue from './SearchAliasListValue';
import { isSearchAliasList } from './searchAliases';
import { isValidationJobList } from './validationJobs';

/** Shared list formatting plus the dynamic Findings field on native constraint Show. */
export default function ResourceListValue({ record, property, resource, where }) {
  if (isValidationJobList(resource))
    return <ValidationJobListValue record={record} property={property} resource={resource} />;
  if (isValidationConstraintList(resource))
    return <ValidationConstraintListValue record={record} property={property} resource={resource} where={where} />;
  if (isSearchAliasList(resource))
    return <SearchAliasListValue record={record} property={property} resource={resource} />;
  const raw = record.params[property.path];
  const datasetName = resource.id === 'dataset_catalog' && property.custom?.spliceName;
  // Match the public Dataset title precedence; legacy dataset_name is only a fallback.
  const value = datasetName
    ? record.params.title?.trim() || record.params.dataset_name?.trim() || `Dataset #${record.params.id ?? record.id}`
    : raw === null || raw === undefined || raw === ''
      ? '—'
      : String(raw);
  const show = record.recordActions.find(({ name }) => name === 'show');
  const className = `splice-admin-list-value${property.path === 'id' ? ' splice-admin-list-id' : ''}`;
  if (property.custom?.spliceName && show) {
    return (
      <ActionButton action={show} resourceId={resource.id} recordId={record.id}>
        <a className={className} title={value}>
          {value}
        </a>
      </ActionButton>
    );
  }
  const linkLabel = property.custom?.spliceLinkLabel;
  const url = linkLabel ? httpURL(raw) : null;
  if (url) {
    return (
      <a
        className="splice-admin-license-link"
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        title={value}
        aria-label={`${linkLabel} (opens in a new tab)`}
      >
        {linkLabel} <Icon icon="ExternalLink" size={14} />
      </a>
    );
  }
  return (
    <span className={className} title={value}>
      {value}
    </span>
  );
}
