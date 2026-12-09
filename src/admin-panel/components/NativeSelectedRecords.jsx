import React, { useContext } from 'react';
import { OriginalSelectedRecords } from 'adminjs';
import { TableCaption } from '@adminjs/design-system';
import { nativeDeletionPresentation } from './nativeDeletionPresentation';
import { NativeDeletionContext } from './useNativeDeletion';

export default function NativeSelectedRecords(props) {
  const deletion = useContext(NativeDeletionContext);
  if (!nativeDeletionPresentation(props.resource.id) || !deletion) return <OriginalSelectedRecords {...props} />;
  const records = props.selectedRecords || [];
  if (!records.length) return null;
  const authorized = records.every((record) => record.bulkActions.some((action) => action.name === 'bulkDelete'));
  return (
    <TableCaption>
      <div className="splice-admin-selection-toolbar">
        <strong>{records.length} selected</strong>
        {authorized && (
          <button
            type="button"
            data-testid="action-bulkDelete"
            disabled={deletion.unavailable || !!deletion.target}
            onClick={(event) => deletion.open(records, true, event.currentTarget)}
          >
            Delete Selected
          </button>
        )}
      </div>
    </TableCaption>
  );
}
