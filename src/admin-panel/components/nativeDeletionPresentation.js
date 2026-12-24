import { contentPropertyValue } from './contentProperties';
import { constraintFindings, constraintRecordPresentation } from './validationConstraints';
import { jobCatalogName } from './validationJobs';

const presentations = {
  slc_bundle_catalog: {
    singular: 'Bundle',
    plural: 'Bundles',
    button: 'Bundle',
    buttons: 'Bundles',
    consequence: 'Affected incoming memberships are removed. Child records remain in their catalogs.',
    columns: [
      { key: 'title', label: 'Title' },
      { key: 'persistentID', label: 'Persistent ID' },
      { key: 'type', label: 'Type' },
    ],
  },
  SearchAlias: {
    singular: 'search alias',
    plural: 'search aliases',
    button: 'Alias',
    buttons: 'Aliases',
    columns: [
      { key: 'id', label: 'ID' },
      { key: 'term', label: 'Term' },
      { key: 'synonym', label: 'Synonym' },
    ],
  },
  ValidationJob: {
    singular: 'validation job',
    plural: 'validation jobs',
    button: 'Job',
    buttons: 'Jobs',
    consequence:
      'Deleting a Validation Job also permanently deletes its associated Validation Constraints through the database relationship.',
    columns: [
      { key: 'id', label: 'Job ID' },
      { key: 'catalog_type', label: 'Catalog', value: (record) => jobCatalogName(record.params.catalog_type) },
      { key: 'submitted_at', label: 'Submitted', timestamp: true },
      { key: 'status', label: 'Processing status' },
      {
        key: 'processed',
        label: 'Processed',
        value: (record) => `${record.params.processed ?? '—'} / ${record.params.total ?? '—'}`,
      },
    ],
  },
  ValidationJobConstraint: {
    singular: 'validation constraint',
    plural: 'validation constraints',
    button: 'Constraint',
    buttons: 'Constraints',
    columns: [
      { key: 'id', label: 'ID' },
      {
        key: 'persistentID',
        label: 'Record',
        value: (record) => {
          const reference = constraintRecordPresentation(record);
          return reference.href ? `${reference.text}\n${record.params.persistentID}` : record.params.persistentID;
        },
      },
      { key: 'property', label: 'Property' },
      {
        key: 'constraints',
        label: 'Stored findings',
        value: (record) =>
          constraintFindings(contentPropertyValue(record.params, 'constraints'))
            .map(
              (finding) =>
                `${finding.severityMissing ? 'Severity not recorded' : finding.severity}: ${finding.messageMissing ? 'Message not recorded' : finding.message}`,
            )
            .join('\n') || 'No findings recorded',
      },
      { key: 'job_id', label: 'Job' },
    ],
  },
};
export function nativeDeletionPresentation(resourceId) {
  return Object.hasOwn(presentations, resourceId) ? presentations[resourceId] : null;
}
