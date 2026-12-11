import React from 'react';
import { ActionButton, useTranslation } from 'adminjs';
import { Button, Icon } from '@adminjs/design-system';
import { useLocation } from 'react-router-dom';

export default function ResourceRecordActions({ resource, record, action }) {
  const { translateAction } = useTranslation();
  const location = useLocation();
  return (record?.recordActions || [])
    .filter((entry) => entry.name !== action.name)
    .map((entry) => (
      <ActionButton
        key={entry.name}
        action={entry}
        resourceId={resource.id}
        recordId={record.id}
        search={location.search}
      >
        <Button as="a" variant="outlined">
          <Icon icon={entry.icon} />
          {translateAction(entry.label, resource.id)}
        </Button>
      </ActionButton>
    ));
}
