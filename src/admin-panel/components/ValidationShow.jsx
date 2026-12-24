import React from 'react';
import { Link } from 'react-router-dom';
import { Icon } from '@adminjs/design-system';
import ResourceShow from './ResourceShow';
import ContentRecordValue from './ContentRecordValue';
import ContentUrl from './ContentUrl';
import CopyableValue from './CopyableValue';
import { httpURL } from './CatalogRecordNavigation';
import StoredFindings from './StoredFindings';
import { groupProperties } from './contentProperties';
import { jobRecordLinks, jobCatalogName, jobStatusTone } from './validationJobs';
import { constraintRecordPresentation, constraintJobLinks } from './validationConstraints';

const jobGroups = [
  { id: 'basic', title: 'Job Information', fields: ['id', 'catalog_type', 'submitted_at', 'url'] },
  { id: 'processing', title: 'Processing Results', fields: ['status', 'total', 'processed', 'saved', 'updated', 'rejected', 'warnings'] },
];
const constraintGroups = [
  { id: 'basic', title: 'Record Information', fields: ['id', 'catalog_type', 'record_number', 'persistentID', 'property'] },
  { id: 'findings', title: 'Stored Findings', fields: ['constraints'] },
  { id: 'job', title: 'Associated Job', fields: ['job_id', 'job'] },
];
export default function ValidationShow(props) {
  const { resource, record } = props;
  const job = resource.id === 'ValidationJob';
  const links = job ? jobRecordLinks(record) : constraintJobLinks(record);
  const reference = !job && constraintRecordPresentation(record);
  const renderValue = (property) => {
    const path = property.propertyPath,
      value = record.params[path];
    if (!job && path === 'persistentID')
      return (
        <>
          {reference.href && <Link to={reference.href}>{reference.text}</Link>}
          {httpURL(value) ? (
            <ContentUrl value={value} label="Original persistent ID" />
          ) : (
            <ContentRecordValue {...{ property, resource, record }} />
          )}
        </>
      );
    if (!job && path === 'job_id' && links)
      return (
        <CopyableValue value={links.id} label="Associated Job ID">
          <Link to={links.show} title={links.id}>
            {links.id}
          </Link>
        </CopyableValue>
      );
    if (job && path === 'id') return <CopyableValue value={String(value ?? record.id)} label="Job ID" />;
    if (path === 'catalog_type') return <span>{jobCatalogName(value)}</span>;
    if (job && path === 'status')
      return (
        <>
          <span className={`splice-admin-job-status splice-admin-job-status-${jobStatusTone(value)}`}>
            {value ?? '—'}
          </span>
          <p className="splice-admin-job-complete-note">
            Processing completion does not mean validation succeeded. Review the stored findings and submission for
            validation results.
          </p>
        </>
      );
    if (job && path === 'url') return <ContentUrl value={links.review} label="Review URL" relative />;
    return <ContentRecordValue {...{ property, resource, record }} />;
  };
  return (
    <ResourceShow
      key={`${resource.id}-${record.id}`}
      {...props}
      title={job ? `Validation Job ${record.id}` : `Validation Constraint #${record.id}`}
      description={
        job
          ? 'Review submission details and processing results.'
          : 'Review the original record reference and stored validation findings.'
      }
      groups={groupProperties(resource.showProperties, job ? jobGroups : constraintGroups)}
      left={job ? ['basic', 'additional'] : ['basic', 'job', 'additional']}
      right={job ? ['processing'] : ['findings']}
      renderValue={renderValue}
      renderSection={
        job ? undefined : (group) => (group.id === 'findings' ? <StoredFindings record={record} /> : undefined)
      }
      links={
        job && (
          <nav className="splice-admin-record-links" aria-label="Validation job navigation">
            <Link to={links.findings}>
              <Icon icon="List" />
              View Findings
            </Link>
            <a href={links.review}>
              <Icon icon="ExternalLink" />
              Review Submission
            </a>
          </nav>
        )
      }
    />
  );
}
