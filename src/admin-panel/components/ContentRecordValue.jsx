import React from 'react';
import { BasePropertyComponent, useTranslation } from 'adminjs';
import { contentPropertyValue, showPropertyLabel } from './contentProperties';
import ResourceTimestamp from './ResourceTimestamp';
import ContentUrl from './ContentUrl';
import CopyableValue from './CopyableValue';
import { httpURL } from './CatalogRecordNavigation';

function Value({ value, label, copyIdentifier }) {
  if (value === null || value === undefined || value === '') return <span>—</span>;
  if (Array.isArray(value))
    return value.length ? (
      <ul className="splice-content-values">
        {value.map((item, index) => (
          <li key={index}>
            <Value value={item} label={label} copyIdentifier={copyIdentifier} />
          </li>
        ))}
      </ul>
    ) : (
      <span>—</span>
    );
  if (typeof value === 'object') return <pre>{JSON.stringify(value, null, 2)}</pre>;
  const text = String(value);
  if (httpURL(text)) return <ContentUrl value={text} label={label} />;
  if (copyIdentifier) return <CopyableValue value={text} label={label} />;
  return <span>{text}</span>;
}
export default function ContentRecordValue({ property, resource, record }) {
  const { translateProperty } = useTranslation();
  // Keep custom renderers and relation navigation rather than flattening their content to text.
  if (property.components?.show || property.reference)
    return <BasePropertyComponent where="show" {...{ property, resource, record }} />;
  const value = contentPropertyValue(record.params, property.propertyPath);
  if (['datetime', 'date'].includes(property.type)) return <ResourceTimestamp value={value} />;
  return (
    <Value
      value={value}
      label={showPropertyLabel(translateProperty(property.label, resource.id))}
      copyIdentifier={['persistentID', 'name_identifier'].includes(property.propertyPath)}
    />
  );
}
