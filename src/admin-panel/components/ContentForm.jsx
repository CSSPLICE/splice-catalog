import React, { useEffect, useRef, useState } from 'react';
import { BasePropertyComponent, useQueryParams, useRecord } from 'adminjs';
import { useLocation, useNavigate } from 'react-router-dom';
import { FormActions, ResourceFormCard, ResourcePage, ResourceState } from './ResourcePresentation';
import ResourceRecordActions from './ResourceRecordActions';
import { catalogPresentation, contentPropertyGroups, propertyHasError } from './contentProperties';

export default function ContentForm({ resource, action, record: initialRecord }) {
  const fields = resource.editProperties;
  const presentation = catalogPresentation(resource);
  const simple = resource.id === 'SearchAlias';
  const paths = fields.filter((property) => !property.isDisabled).map((property) => property.propertyPath);
  const { parsedQuery } = useQueryParams();
  const initial = useRef(null);
  if (!initial.current) {
    const defaults = Object.fromEntries(Object.entries(parsedQuery || {}).filter(([key]) => paths.includes(key)));
    initial.current = initialRecord || { params: defaults, errors: {}, populated: {} };
  }
  const { record, handleChange, submit, loading, setRecord } = useRecord(
    initialRecord || initial.current,
    resource.id,
    { includeParams: paths },
  );
  const navigate = useNavigate(),
    location = useLocation(),
    locked = useRef(false),
    mounted = useRef(false);
  const [error, setError] = useState(null),
    [uncertain, setUncertain] = useState(false);
  const sections = useRef(new Map());
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (initialRecord) setRecord(initialRecord);
  }, [initialRecord]);
  useEffect(() => {
    for (const group of contentPropertyGroups(fields, resource.id)) {
      if (group.properties.some((property) => propertyHasError(property, record.errors))) {
        const section = sections.current.get(group.id);
        if (section) section.open = true;
      }
    }
  }, [record.errors]);
  const query = new URLSearchParams(location.search);
  query.delete('recordIds');
  query.delete('refresh');
  // Property-prefill query values belong to New, not to the return list.
  Object.keys(resource.properties).forEach((key) => query.delete(key));
  const listUrl = `/admin/resources/${encodeURIComponent(resource.id)}?${query}`;
  const save = async (event) => {
    event.preventDefault();
    if (locked.current || loading || uncertain) return;
    locked.current = true;
    setError(null);
    try {
      const { data } = await submit();
      if (!mounted.current) return;
      const errors = data.record?.errors || {};
      if (data.redirectUrl && data.record?.id && data.notice?.type !== 'error' && !Object.keys(errors).length)
        navigate(listUrl);
      else if (data.record?.baseError) setError(data.record.baseError.message || 'Unable to save this record.');
      else if (Object.keys(errors).length) {
        const unmapped = Object.entries(errors)
          .filter(([path]) => !fields.some((property) => propertyHasError(property, { [path]: errors[path] })))
          .map(([, issue]) => issue.message)
          .filter(Boolean);
        setError(
          unmapped.length
            ? unmapped.join(' ')
            : simple
              ? 'Unable to save. Review the field errors.'
              : 'Unable to save. Review the expanded sections and field errors.',
        );
      } else if (data.notice?.type === 'error' || !data.record?.id)
        setError('Save was not confirmed. Review this record before submitting again.');
    } catch {
      if (mounted.current) {
        setError(
          'Save could not be confirmed. Your entered values are preserved. Return to the list and check the record before submitting again.',
        );
        setUncertain(true);
      }
    } finally {
      locked.current = false;
    }
  };
  const invalid = (event) => {
    // A browser-required field can be inside a collapsed native details element.
    const section = event.target.closest('details');
    if (section) section.open = true;
  };
  const isNew = action.name === 'new';
  return (
    <div className="splice-content-record-page">
      <ResourcePage
        resource={resource}
        action={action}
        actions={!simple && <ResourceRecordActions resource={resource} record={initialRecord} action={action} />}
        title={`${isNew ? 'Create New' : 'Edit'} ${presentation.name}`}
        description={
          simple
            ? isNew
              ? 'Add a new search alias.'
              : 'Update the search alias details.'
            : isNew
              ? `Add a new ${presentation.singular} record to the catalog.`
              : `Update the ${presentation.singular} catalog information.`
        }
      >
        <div onInvalidCapture={invalid}>
          <ResourceFormCard
            tag={`${resource.id}-${action.name}-form`}
            onSubmit={save}
            busy={loading}
            actions={
              <FormActions
                busy={loading}
                locked={uncertain}
                onCancel={() => navigate(listUrl)}
                label={isNew ? 'Create' : 'Save Changes'}
                submitTag={`${resource.id}-${action.name}-drawer-submit`}
              />
            }
          >
            {simple ? (
              <div className="splice-content-form-fields splice-admin-simple-fields">
                {fields.map((property) => (
                  <div className="splice-content-form-field" key={property.propertyPath}>
                    <BasePropertyComponent where="edit" {...{ property, resource, record }} onChange={handleChange} />
                    {property.propertyPath === 'is_active' && (
                      <p className="splice-admin-field-help">1 = Active · 0 = Inactive.</p>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              contentPropertyGroups(fields, resource.id).map((group) => (
                <details
                  className="splice-content-form-section"
                  key={group.id}
                  open={group.id === 'basic' ? true : undefined}
                  ref={(node) => {
                    if (node) sections.current.set(group.id, node);
                    else sections.current.delete(group.id);
                  }}
                >
                  <summary>{group.title}</summary>
                  <div className="splice-content-form-fields">
                    {group.properties.map((property) => (
                      <div className="splice-content-form-field" key={property.propertyPath}>
                        <BasePropertyComponent
                          where="edit"
                          {...{ property, resource, record }}
                          onChange={handleChange}
                        />
                      </div>
                    ))}
                  </div>
                </details>
              ))
            )}
            {error && <ResourceState error>{error}</ResourceState>}
          </ResourceFormCard>
        </div>
      </ResourcePage>
    </div>
  );
}
