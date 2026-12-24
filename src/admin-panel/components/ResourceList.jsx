import React, { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Button, Icon, Table, TableBody } from '@adminjs/design-system';
import { ActionButton, Breadcrumbs, RecordsTable, useFilterDrawer, useSelectedRecords, useTranslation } from 'adminjs';
import useNativeDeletion, { NativeDeletionContext } from './useNativeDeletion';
import NativeDeletePresentation from './NativeDeletePresentation';
import { nativeDeletionPresentation } from './nativeDeletionPresentation';
import ResourceListPagination from './ResourceListPagination';
import ResourceListTableHeader from './ResourceListTableHeader';
import { ResourceListContext } from './ResourceListContext';
import useCatalogListRecords from './useCatalogListRecords';
import useCatalogDeletion, { CatalogDeletionContext } from './useCatalogDeletion';
import CatalogDeleteConfirmation from './CatalogDeleteConfirmation';
import { catalogDescriptor } from './catalogDeletion';
import useListScrollStability from './useListScrollStability';
import { isValidationJobList } from './validationJobs';
import ValidationJobSummary from './ValidationJobSummary';
import { isSearchAliasList } from './searchAliases';
import { isValidationConstraintList } from './validationConstraints';

/** Keep perPage when the native filter drawer rewrites its query (AdminJS 7 omits it).
 * Normalize before loading records so we never fetch an unintended page size. */
export default function ResourceList(props) {
  const location = useLocation();
  const navigate = useNavigate();
  const previous = useRef({ resourceId: props.resource.id, perPage: '25' });
  if (previous.current.resourceId !== props.resource.id)
    previous.current = { resourceId: props.resource.id, perPage: '25' };
  const query = new URLSearchParams(location.search);
  if (!query.has('perPage') || query.has('refresh')) {
    if (!query.has('perPage')) query.set('perPage', previous.current.perPage);
    if (query.has('refresh')) query.delete('recordIds');
    query.delete('refresh');
  }
  previous.current.perPage = query.get('perPage');
  const search = query.toString();
  useEffect(() => {
    if (search !== new URLSearchParams(location.search).toString())
      navigate({ pathname: location.pathname, search, hash: location.hash }, { replace: true, state: location.state });
  }, [search, location, navigate]);
  if (
    !catalogDescriptor(props.resource) &&
    !isValidationJobList(props.resource) &&
    !isValidationConstraintList(props.resource) &&
    !isSearchAliasList(props.resource)
  )
    return null;
  return <ResourceListContent key={props.resource.id} {...props} search={search} />;
}

function ResourceListContent({ resource, action, search }) {
  const { records, loading, stale, direction, sortBy, page, total, fetchData, perPage, catalogRecordLookup } =
    useCatalogListRecords(resource.id, search);
  const { selectedRecords, handleSelect, handleSelectAll, setSelectedRecords } = useSelectedRecords(records);
  const { translateLabel, translateMessage } = useTranslation();
  const { toggleFilter, filtersCount } = useFilterDrawer();
  const location = useLocation();
  const navigate = useNavigate();
  const navigation = useRef({ rendered: search, requested: search });
  if (navigation.current.rendered !== search) navigation.current = { rendered: search, requested: search };
  const scroll = useListScrollStability(loading, search);
  const refreshList = (source) => {
    scroll.capture(source);
    return fetchData();
  };
  const deletion = useCatalogDeletion(resource, refreshList, loading || stale, location.search);
  const aliases = isSearchAliasList(resource);
  const nativeDeletion = useNativeDeletion(resource, () => refreshList(), loading || stale);
  const jobs = isValidationJobList(resource);
  const constraints = isValidationConstraintList(resource);
  const filteredJob = new URLSearchParams(search).get('filters.job_id');
  const create = resource.resourceActions.find(({ name }) => name === 'new');
  const hasBulkActions = records.some((record) => record.bulkActions.length > 0);
  const filtered = [...new URLSearchParams(search).keys()].some((key) => key.startsWith('filters.'));
  const listUnavailable = stale && !records.length;
  useEffect(() => {
    const query = new URLSearchParams(location.search);
    const ids = query.get('refresh') ? [] : (query.get('recordIds') || '').split(',');
    setSelectedRecords(records.filter((record) => ids.includes(String(record.id))));
  }, [resource.id, location.search, records]);
  const updateQuery = (values, source) => {
    const query = new URLSearchParams(location.search);
    Object.entries(values).forEach(([key, value]) => query.set(key, value));
    query.delete('recordIds');
    if (query.toString() === navigation.current.requested) return;
    // Two activations in the same event loop must not insert duplicate history entries.
    navigation.current.requested = query.toString();
    scroll.capture(source);
    navigate({ search: query.toString() });
  };
  const start = records.length ? (page - 1) * perPage + 1 : 0;
  const end = records.length ? Math.min(total, start + records.length - 1) : 0;
  return (
    <NativeDeletionContext.Provider value={nativeDeletionPresentation(resource.id) ? nativeDeletion : null}>
      <section
        className={`splice-admin-resource-list${jobs ? ' splice-admin-validation-jobs' : ''}${constraints ? ' splice-admin-validation-constraints' : ''}${aliases ? ' splice-admin-search-aliases' : ''}`}
        aria-labelledby="splice-resource-title"
      >
        <Breadcrumbs resource={resource} actionName="list" />
        <header className="splice-admin-list-heading" inert={deletion.busy ? '' : undefined}>
          <div>
            <h1 id="splice-resource-title" tabIndex={-1}>
              {translateLabel(resource.name, resource.id)}
            </h1>
            <p>{translateMessage('listDescription', resource.id)}</p>
          </div>
          <div className="splice-admin-list-actions">
            {action.showFilter && (
              <Button type="button" variant="outlined" onClick={toggleFilter} data-css={`${resource.id}-filter-button`}>
                <Icon icon="Filter" />
                Filter{filtersCount > 0 ? ` (${filtersCount})` : ''}
              </Button>
            )}
            {create && (
              <ActionButton action={create} resourceId={resource.id}>
                <Button as="a" variant="contained">
                  <Icon icon="Plus" />
                  Create New
                </Button>
              </ActionButton>
            )}
          </div>
        </header>
        {jobs && <ValidationJobSummary records={records} />}
        {constraints && filteredJob && (
          <p className="splice-admin-job-filter" role="status">
            <Icon icon="Filter" />
            <span>
              Findings for job <strong>{filteredJob}</strong>
            </span>
          </p>
        )}
        {constraints && !loading && catalogRecordLookup === 'unavailable' && (
          <p className="splice-admin-catalog-lookup-note" role="status">
            Content titles are temporarily unavailable. Historical record identifiers are shown.
          </p>
        )}
        {deletion.feedback && (
          <div
            className={`splice-admin-delete-feedback splice-admin-delete-feedback-${deletion.feedback.kind}`}
            role={deletion.feedback.kind === 'deleted' ? 'status' : 'alert'}
            data-testid="catalog-delete-feedback"
          >
            <strong>{deletion.feedback.heading}</strong>
            <p>{deletion.feedback.message}</p>
            <span>Record ID: {deletion.feedback.id}</span>
          </div>
        )}
        {stale && !loading && (
          <div className="splice-admin-list-stale" role="alert">
            <strong>
              {listUnavailable ? 'Could not load records.' : 'List refresh failed — displayed records may be stale.'}
            </strong>
            <p>Use Refresh List to try again.</p>
          </div>
        )}
        {(stale || deletion.feedback) && (
          <button
            type="button"
            className="splice-admin-refresh-list"
            disabled={loading || deletion.busy}
            onClick={(event) => void refreshList(event.currentTarget)}
          >
            {loading ? 'Refreshing...' : 'Refresh List'}
          </button>
        )}
        <div
          className="splice-admin-list-card"
          data-css={`${resource.id}-list-table-wrapper`}
          aria-busy={loading}
          data-stale={stale}
          inert={deletion.busy ? '' : undefined}
        >
          <div className="splice-admin-list-summary" role="status" aria-live="polite">
            <strong>
              <Icon icon="Layers" />{' '}
              {loading
                ? 'Loading records…'
                : listUnavailable
                  ? 'Records unavailable'
                  : `${total.toLocaleString()} ${total === 1 ? 'record' : 'records'}`}
            </strong>
            {!listUnavailable && (!loading || records.length > 0) && (
              <span>
                Showing {start.toLocaleString()}–{end.toLocaleString()} of {total.toLocaleString()} records
              </span>
            )}
          </div>
          <p className="splice-admin-list-scroll-hint" id="splice-list-scroll-hint">
            Scroll the table to see all columns and actions.
          </p>
          <div
            className={`splice-admin-list-table${hasBulkActions ? '' : ' splice-admin-list-no-selection'}`}
            role="region"
            aria-label={`${translateLabel(resource.name, resource.id)} records`}
            tabIndex={0}
            aria-describedby="splice-list-scroll-hint"
            style={{ '--splice-admin-list-page-rows': Math.min(perPage, total) }}
          >
            <CatalogDeletionContext.Provider value={deletion}>
              <ResourceListContext.Provider
                value={new Map(records.map((record, index) => [String(record.id), (page - 1) * perPage + index + 1]))}
              >
                {!loading && !records.length ? (
                  <Table data-css={`${resource.id}-table`}>
                    <ResourceListTableHeader
                      properties={resource.listProperties}
                      titleProperty={resource.titleProperty}
                      direction={direction}
                      sortBy={sortBy}
                    />
                    {!stale && (
                      <TableBody>
                        <tr>
                          <td colSpan={resource.listProperties.length + 2}>
                            {filtered ? 'No records match the current filters.' : 'No records in this catalog yet.'}
                          </td>
                        </tr>
                      </TableBody>
                    )}
                  </Table>
                ) : (
                  <RecordsTable
                    resource={resource}
                    records={records}
                    isLoading={loading}
                    direction={direction}
                    sortBy={sortBy}
                    actionPerformed={() => refreshList()}
                    selectedRecords={selectedRecords}
                    onSelect={hasBulkActions ? handleSelect : undefined}
                    onSelectAll={hasBulkActions ? handleSelectAll : undefined}
                  />
                )}
              </ResourceListContext.Provider>
            </CatalogDeletionContext.Provider>
          </div>
          <ResourceListPagination
            page={page}
            perPage={perPage}
            total={total}
            loading={loading || deletion.busy || listUnavailable}
            onChange={updateQuery}
            footerRef={scroll.footer}
          />
        </div>
        {jobs && (
          <p className="splice-admin-job-complete-note">
            <Icon icon="Info" />
            Complete means processing has finished. It does not mean every record passed validation.
          </p>
        )}
        {constraints && (
          <p className="splice-admin-job-complete-note">
            <Icon icon="Info" />
            Findings are historical and do not necessarily represent current catalog errors. Referenced catalog records
            may no longer exist.
          </p>
        )}
        {aliases && (
          <p className="splice-admin-job-complete-note">
            <Icon icon="Info" />
            Status describes this alias record and does not confirm Meilisearch synchronization.
          </p>
        )}
        {nativeDeletionPresentation(resource.id) && (
          <NativeDeletePresentation resource={resource} deletion={nativeDeletion} />
        )}
        {deletion.target && (
          <CatalogDeleteConfirmation
            target={deletion.target}
            busy={deletion.busy}
            onCancel={deletion.cancel}
            onConfirm={deletion.confirm}
          />
        )}
      </section>
    </NativeDeletionContext.Provider>
  );
}
