import React, { useContext, useEffect, useRef } from 'react';
import { CheckBox, Icon, Placeholder, TableCell, TableRow } from '@adminjs/design-system';
import {
  ActionButton,
  BasePropertyComponent,
  OriginalRecordInList,
  useActionResponseHandler,
  useModal,
  useTranslation,
  buildActionClickHandler,
} from 'adminjs';
import { useLocation, useNavigate } from 'react-router-dom';
import { ResourceListContext } from './ResourceListContext';
import { catalogDescriptor, deletionTarget } from './catalogDeletion';
import { CatalogDeletionContext } from './useCatalogDeletion';

export default function ResourceListRecord(props) {
  if (!catalogDescriptor(props.resource)) {
    return <OriginalRecordInList {...props} />;
  }
  return <ListRecord {...props} />;
}

/** Native action dispatch with a keyboard/touch operable disclosure instead of a hover-only menu. */
function ListRecord({ resource, record, actionPerformed, isLoading, onSelect, isSelected }) {
  const navigate = useNavigate(),
    location = useLocation();
  const translateFunctions = useTranslation(),
    modalFunctions = useModal();
  const actionResponseHandler = useActionResponseHandler(actionPerformed);
  const menu = useRef(null);
  const rowNumber = useContext(ResourceListContext).get(String(record.id));
  const catalog = catalogDescriptor(resource);
  const target = deletionTarget(resource, record);
  const deletion = useContext(CatalogDeletionContext);
  const canView = record.recordActions.some(({ name }) => name === 'show');
  const edit = record.recordActions.find(({ name }) => name === 'edit');
  useEffect(() => {
    const closeOutside = (event) => {
      if (menu.current?.open && !menu.current.contains(event.target)) menu.current.open = false;
    };
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, []);
  const primary =
    record.recordActions.find(({ name }) => name === 'show') ||
    record.recordActions.find(({ name }) => name === 'edit');
  const handleClick = (event) => {
    if (!primary || event.target.closest('a, button, input, details')) return;
    buildActionClickHandler({
      action: primary,
      params: { resourceId: resource.id, recordId: record.id },
      actionResponseHandler,
      navigate,
      location,
      translateFunctions,
      modalFunctions,
    })(event);
  };
  return (
    <TableRow
      className={isSelected ? 'selected' : 'not-selected'}
      data-id={record.id}
      data-css={`${resource.id}-table-row`}
      onClick={handleClick}
    >
      <TableCell className="splice-admin-list-selection">
        {onSelect && record.bulkActions.length > 0 && (
          <CheckBox aria-label={`Select record ${record.id}`} checked={isSelected} onChange={() => onSelect(record)} />
        )}
      </TableCell>
      <TableCell className="splice-admin-list-row-number" data-row-number={rowNumber}>
        {isLoading ? '—' : rowNumber}
      </TableCell>
      {resource.listProperties.map((property) => (
        <TableCell
          key={property.propertyPath}
          data-property-name={property.propertyPath}
          data-css={`${resource.id}-${property.name}-table-cell`}
        >
          {isLoading ? (
            <Placeholder style={{ height: 14 }} />
          ) : (
            <BasePropertyComponent where="list" property={property} resource={resource} record={record} />
          )}
        </TableCell>
      ))}
      <TableCell className="options">
        {(catalog ? canView || edit : record.recordActions.length > 0) && (
          <details
            ref={menu}
            className="splice-admin-row-actions"
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                menu.current.open = false;
                menu.current.querySelector('summary').focus();
              }
            }}
          >
            <summary aria-label={`Actions for record ${record.id}`} data-testid="actions-dropdown">
              <Icon icon="MoreHorizontal" />
            </summary>
            <div className="splice-admin-row-action-links">
              {(catalog
                ? record.recordActions.filter(({ name }) => ['show', 'edit'].includes(name))
                : record.recordActions
              ).map((action) => (
                <ActionButton
                  key={action.name}
                  action={action}
                  resourceId={resource.id}
                  recordId={record.id}
                  actionPerformed={actionPerformed}
                >
                  <a>
                    <Icon icon={catalog ? (action.name === 'show' ? 'Eye' : 'Edit') : action.icon} />
                    {catalog
                      ? action.name === 'show'
                        ? 'View'
                        : 'Edit'
                      : translateFunctions.translateAction(action.label, resource.id)}
                  </a>
                </ActionButton>
              ))}
              {target && canView && deletion && (
                <button
                  type="button"
                  className="splice-admin-catalog-delete"
                  data-testid="catalog-record-delete"
                  disabled={isLoading || !deletion.canDelete(target.id)}
                  onClick={() => {
                    deletion.open(record, menu.current.querySelector('summary'));
                    menu.current.open = false;
                  }}
                >
                  <Icon icon="Trash2" />
                  Delete
                </button>
              )}
            </div>
          </details>
        )}
      </TableCell>
    </TableRow>
  );
}
