import React from 'react';
import { ActionButton } from 'adminjs';
import ResourceTimestamp from './ResourceTimestamp';
import { jobCatalogName, jobNumber, jobStatusTone } from './validationJobs';

/** Presentation of stored fields only. Native Show retains the complete UUID and original metadata. */
export default function ValidationJobListValue({ record, property, resource }) {
  const value = record.params[property.path];
  if (property.path === 'catalog_type') {
    const name = jobCatalogName(value);
    const show = record.recordActions.find(({ name }) => name === 'show');
    return show ? (
      <ActionButton action={show} resourceId={resource.id} recordId={record.id}>
        <a className="splice-admin-list-value" title={name}>
          {name}
        </a>
      </ActionButton>
    ) : (
      <span>{name}</span>
    );
  }
  if (property.path === 'status')
    return (
      <span
        className={`splice-admin-job-status splice-admin-job-status-${jobStatusTone(value)}`}
        title={`Stored status: ${value ?? '—'}`}
      >
        {value ?? '—'}
      </span>
    );
  if (property.path === 'processed')
    return (
      <span className="splice-admin-job-number">
        {jobNumber(value)}/{jobNumber(record.params.total)}
      </span>
    );
  if (property.path === 'submitted_at') return <ResourceTimestamp value={value} />;
  return <span className="splice-admin-job-number">{jobNumber(value)}</span>;
}
