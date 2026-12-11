import React from 'react';
import ResourceShow from './ResourceShow';
import { catalogPresentation, contentPropertyGroups } from './contentProperties';

export default function ContentShow(props) {
  const { resource, record } = props;
  const presentation = catalogPresentation(resource);
  return (
    <ResourceShow
      key={`${resource.id}-${record.id}`}
      {...props}
      groups={contentPropertyGroups(resource.showProperties, resource.id)}
      title={
        record.params[presentation.titleField] || record.params.dataset_name || `${presentation.name} #${record.id}`
      }
      description={`View details for this ${presentation.singular} record.`}
      left={presentation.left}
      right={presentation.right}
    />
  );
}
