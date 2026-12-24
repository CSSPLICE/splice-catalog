import React from 'react';
import { Link } from 'react-router-dom';
import ValidationFindings from './ValidationFindings';
import { constraintRecordPresentation, constraintJobLinks, propertyLabel, storedText } from './validationConstraints';

export default function ValidationConstraintListValue({ record, property, where }) {
  const value = record.params[property.path];
  if (property.path === 'constraints') return <ValidationFindings key={record.id} record={record} where={where} />;
  if (property.path === 'property') return <span title={storedText(value)}>{propertyLabel(value)}</span>;
  const text = storedText(value);
  const show = record.recordActions.find(({ name }) => name === 'show');
  if (property.path === 'persistentID') {
    const reference = constraintRecordPresentation(record);
    const input = record.params.record_number;
    const catalog = record.params.catalog_type || 'Unknown catalog';
    if (input != null && !reference.href) {
      return <span title={reference.title}>{catalog} · #{input} · {reference.text}</span>;
    }
    return reference.href ? (
      <Link
        to={reference.href}
        className="splice-admin-list-value"
        title={reference.title}
        aria-label={`View ${catalog === 'SLCBundle' ? 'Bundle' : 'Content'} record ${reference.text}; historical reference ${reference.title}`}
      >
        {input == null ? reference.text : `${catalog === 'SLCBundle' ? 'Bundle' : 'Content'} · #${input} · ${reference.text}`}
      </Link>
    ) : (
      <span className="splice-admin-list-value" title={reference.title}>
        {reference.text}
      </span>
    );
  }
  if (property.path === 'job_id') {
    const job = constraintJobLinks(record);
    return job && show ? (
      <Link to={job.show} className="splice-admin-list-value" title={job.id} aria-label={`View job ${job.id}`}>
        {job.id.length > 16 ? `${job.id.slice(0, 8)}…${job.id.slice(-4)}` : job.id}
      </Link>
    ) : (
      <span>{text}</span>
    );
  }
  return (
    <span className="splice-admin-list-value splice-admin-list-id" title={text}>
      {text}
    </span>
  );
}
