import React from 'react';
import ResourceShow from './ResourceShow';
import SearchAliasListValue from './SearchAliasListValue';
import { aliasText } from './searchAliases';

export default function SearchAliasShow(props) {
  const { resource, record } = props;
  return (
    <ResourceShow
      key={`${resource.id}-${record.id}`}
      {...props}
      title="Search Alias"
      description="View search alias details."
      groups={[{ id: 'basic', title: 'Alias Details', properties: resource.showProperties }]}
      renderValue={(property) =>
        ['is_active', 'created_at', 'updated_at'].includes(property.propertyPath) ? (
          <SearchAliasListValue
            resource={resource}
            record={record}
            property={{ ...property, path: property.propertyPath }}
          />
        ) : (
          aliasText(record.params[property.propertyPath])
        )
      }
    />
  );
}
