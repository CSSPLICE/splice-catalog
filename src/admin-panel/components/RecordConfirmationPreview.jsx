import React from 'react';
import ResourceTimestamp from './ResourceTimestamp';

const previewValue = (record, column, format) =>
  column.timestamp ? (
    <ResourceTimestamp value={record.params[column.key]} />
  ) : (
    format(column.value ? column.value(record) : record.params[column.key])
  );

/** Configurable previews keep record values fully readable, including long strings. */
export function RecordConfirmationDetails({ record, columns, format = String }) {
  return (
    <dl className="splice-admin-confirm-details">
      {columns.map((column) => (
        <div key={column.key}>
          <dt>{column.label}</dt>
          <dd>{previewValue(record, column, format)}</dd>
        </div>
      ))}
    </dl>
  );
}
export function SelectedRecordsPreview({ records, columns, format = String, label = 'Selected records' }) {
  return (
    <div
      className={`splice-admin-confirm-preview${columns.length > 3 ? ' splice-admin-confirm-preview-many' : ''}`}
      tabIndex={0}
      role="region"
      aria-label={label}
    >
      <table>
        <thead>
          <tr>
            {columns.map(({ key, label: heading }) => (
              <th key={key} scope="col">
                {heading}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {records.map((record) => (
            <tr key={record.id}>
              {columns.map((column) => (
                <td key={column.key} data-label={column.label}>
                  {previewValue(record, column, format)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
