import React, { useContext, useRef } from 'react';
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
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { ResourceListContext } from './ResourceListContext';
import { catalogDescriptor, deletionTarget } from './catalogDeletion';
import { CatalogDeletionContext } from './useCatalogDeletion';
import { isValidationJobList, jobRecordLinks } from './validationJobs';
import { isValidationConstraintList, constraintJobLinks } from './validationConstraints';
import { isSearchAliasList } from './searchAliases';
import ResourceRowActions from './ResourceRowActions';
import { bundleResourceId } from './bundleAdmin';

export default function ResourceListRecord(props) {
  if (
    !catalogDescriptor(props.resource) &&
    !isValidationJobList(props.resource) &&
    !isValidationConstraintList(props.resource) &&
    !isSearchAliasList(props.resource)
  ) {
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
  const bundles = resource.id === bundleResourceId;
  const aliases = isSearchAliasList(resource);
  const jobs = isValidationJobList(resource);
  const constraints = isValidationConstraintList(resource);
  const jobLinks = jobs ? jobRecordLinks(record) : constraints ? constraintJobLinks(record) : null;
  const target = deletionTarget(resource, record);
  const deletion = useContext(CatalogDeletionContext);
  const canView = record.recordActions.some(({ name }) => name === 'show');
  const edit = record.recordActions.find(({ name }) => name === 'edit');
  const bundleDelete = bundles && record.recordActions.find(({ name }) => name === 'delete');
  const showCatalogDelete = Boolean(target && canView && deletion);
  const deleteButton = (bundleDelete || showCatalogDelete) && (
    <button
      type="button"
      className="splice-admin-catalog-delete"
      data-testid={showCatalogDelete ? 'catalog-record-delete' : undefined}
      disabled={isLoading || (showCatalogDelete && !deletion.canDelete(target.id))}
      onClick={showCatalogDelete ? () => {
        deletion.open(record, menu.current.querySelector('summary'));
        menu.current.open = false;
      } : undefined}
    >
      <Icon icon="Trash2" />
      Delete
    </button>
  );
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
          <ResourceRowActions recordId={record.id} menuRef={menu}>
            {(catalog
              ? record.recordActions.filter(({ name }) => ['show', 'edit'].includes(name))
              : record.recordActions.filter(({ name }) => name === 'show')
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
                  {jobs
                    ? 'View Job'
                    : catalog
                      ? action.name === 'show'
                        ? 'View'
                        : 'Edit'
                      : aliases
                        ? 'View'
                        : 'View Details'}
                </a>
              </ActionButton>
            ))}
            {jobs && canView && (
              <>
                <Link to={jobLinks.findings} data-testid="job-findings">
                  <Icon icon="List" />
                  View Findings
                </Link>
                <a href={jobLinks.review} data-testid="job-review">
                  <Icon icon="ExternalLink" />
                  Review Submission
                </a>
              </>
            )}
            {constraints && canView && jobLinks && (
              <>
                <Link to={jobLinks.show} data-testid="constraint-job">
                  <Icon icon="CheckSquare" />
                  View Job
                </Link>
                <a href={jobLinks.review} data-testid="constraint-review">
                  <Icon icon="ExternalLink" />
                  Review Submission
                </a>
              </>
            )}
            {(jobs || constraints || aliases) &&
              record.recordActions
                .filter(({ name }) => name !== 'show')
                .map((action) => (
                  <ActionButton
                    key={action.name}
                    action={action}
                    resourceId={resource.id}
                    recordId={record.id}
                    actionPerformed={actionPerformed}
                  >
                    <a className={action.name === 'delete' ? 'splice-admin-native-delete' : undefined}>
                      <Icon icon={action.icon} />
                      {translateFunctions.translateAction(action.label, resource.id)}
                    </a>
                  </ActionButton>
                ))}
            {bundleDelete ? (
              <ActionButton
                action={bundleDelete}
                resourceId={resource.id}
                recordId={record.id}
                actionPerformed={actionPerformed}
              >
                {deleteButton}
              </ActionButton>
            ) : deleteButton}
          </ResourceRowActions>
        )}
      </TableCell>
    </TableRow>
  );
}
