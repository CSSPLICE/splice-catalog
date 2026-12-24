import React from 'react';
import ResourceDeleteConfirmation from './ResourceDeleteConfirmation';
import { RecordConfirmationDetails, SelectedRecordsPreview } from './RecordConfirmationPreview';
import { aliasText } from './searchAliases';

import { nativeDeletionPresentation } from './nativeDeletionPresentation';

export default function NativeDeletePresentation({ deletion, resource }) {
  const presentation = nativeDeletionPresentation(resource?.id || 'SearchAlias');
  const { target } = deletion;
  if (!target || !presentation) return null;
  const { singular: name, plural, button, buttons, columns, consequence } = presentation;
  const count = target.ids.length;
  const singular = !target.bulk;
  return (
    <ResourceDeleteConfirmation
      {...deletion}
      wide={target.bulk && columns.length > 3}
      onCancel={deletion.cancel}
      onConfirm={deletion.confirm}
      title={singular ? `Delete ${name}?` : `Delete ${count} ${count === 1 ? name : plural}?`}
      warning={`Are you sure you want to permanently delete ${singular ? `this ${name}` : `these ${count} selected ${count === 1 ? name : plural}`}? This action cannot be undone.${consequence ? ` ${consequence}` : ''}`}
      confirmLabel={singular ? `Delete ${button}` : `Delete ${count} ${count === 1 ? button : buttons}`}
    >
      {singular ? (
        <RecordConfirmationDetails record={target.records[0]} columns={columns} format={aliasText} />
      ) : (
        <SelectedRecordsPreview
          records={target.records}
          columns={columns}
          format={aliasText}
          label={`${count} selected ${count === 1 ? name : plural}`}
        />
      )}
      {target.incoming && (
        <section className="splice-bundle-incoming-preview">
          <h3>Affected incoming memberships ({target.incomingCount})</h3>
          {target.incoming.length ? (
            <ul>{target.incoming.map((row) => (
              <li key={`${row.parentId}:${row.position}`}>
                <strong>{row.parentTitle}</strong> · Member {row.position + 1}
                <div>{row.parentPersistentID} → {row.targetPersistentID}</div>
              </li>
            ))}</ul>
          ) : <p>No incoming memberships will be removed.</p>}
          {target.incoming.length < target.incomingCount && <p>Showing the first {target.incoming.length} memberships.</p>}
        </section>
      )}
    </ResourceDeleteConfirmation>
  );
}
