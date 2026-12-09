import React from 'react';
import { CheckBox } from '@adminjs/design-system';
import { OriginalRecordsTableHeader, SortLink, useTranslation } from 'adminjs';

/** Opt in through property configuration; all unapproved resources keep the stock header. */
export default function ResourceListTableHeader(props) {
  const { properties, sortBy, direction, onSelectAll, selectedAll } = props;
  const { translateProperty } = useTranslation();
  if (
    !properties.some(
      (property) =>
        property.custom?.spliceList ||
        property.custom?.spliceValidationJobs ||
        property.custom?.spliceValidationConstraints ||
        property.custom?.spliceSearchAliases,
    )
  ) {
    return <OriginalRecordsTableHeader {...props} />;
  }
  return (
    <thead>
      <tr>
        <th className="splice-admin-list-selection" scope="col">
          {onSelectAll && (
            <CheckBox aria-label="Select all records on this page" onChange={onSelectAll} checked={selectedAll} />
          )}
        </th>
        <th scope="col" className="splice-admin-list-row-number">
          #
        </th>
        {properties.map((property) => (
          <th
            key={property.propertyPath}
            data-property-name={property.propertyPath}
            className={
              property.custom?.spliceName
                ? 'splice-admin-list-name-column'
                : property.custom?.spliceLinkLabel
                  ? 'splice-admin-list-link-column'
                  : undefined
            }
            scope="col"
            aria-sort={
              sortBy === property.propertyPath ? (direction === 'asc' ? 'ascending' : 'descending') : undefined
            }
          >
            {property.isSortable ? (
              <SortLink property={property} sortBy={sortBy} direction={direction} />
            ) : (
              translateProperty(property.label, property.resourceId)
            )}
          </th>
        ))}
        <th scope="col" className="splice-admin-list-action-heading">
          Action
        </th>
      </tr>
    </thead>
  );
}
