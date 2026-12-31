# Reusing AdminJS components

For **Ontology Classes, Ontology Relations, Ontology Aliases, and Item
Classification** developers. Examples are guidance only; the approved UI is frozen.

For public and AdminJS catalog pages, see [Catalog UI components](../ui-components.md).

## Registration and boundaries

[`src/admin-panel/adminjs-setup.ts`](../../src/admin-panel/adminjs-setup.ts)
passes one `ComponentLoader` to AdminJS. Use IDs returned by
`componentLoader.add(name, relativePath)` in `actions.<name>.component` or
`properties.<name>.components`. Paths are relative to setup; imported children
need no registration.

Existing IDs: `SpliceResourceList`, `SpliceListValue`, `SpliceContentShow`,
`SpliceContentForm`, `SpliceValidationShow`, `SpliceAliasShow`, `SpliceAliasForm`.
Page actions use `hideActionHeader: true` because the shared page supplies its header.
Global `ActionButton`, `SelectedRecords`, `RecordInList`, and `RecordsTableHeader`
overrides have resource guards and native fallbacks.

**Preserve server authorization, `isAccessible`, `isVisible`, action hooks,
property visibility, disabled/required fields, custom renderers, and validation.**
Merge presentation options; use AdminJS-supplied property/action arrays.
Browser visibility does not authorize mutations. `/admin` is protected in
[`src/app.ts`](../../src/app.ts).

## Lists, columns, pagination, and actions

All component paths below are under `src/admin-panel/components/`.

| File / export | Supported input and behavior |
| --- | --- |
| `ResourceList.jsx` → `ResourceList` | AdminJS `{ resource, action }`; list heading, native filter drawer, record count, `RecordsTable`, selection, pagination, and deletion contexts. |
| `ResourceListValue.jsx` → `ResourceListValue` | `{ record, property, resource, where }`; reads `property.path`, formats empty values as `—`, and dispatches resource-specific renderers. |
| `ResourceListRecord.jsx` → `ResourceListRecord` | Native row props: `resource`, `record`, `actionPerformed`, `isLoading`, `onSelect`, `isSelected`; delegates fields to `BasePropertyComponent`. |
| `ResourceListTableHeader.jsx` → `ResourceListTableHeader` | Native `properties`, `sortBy`, `direction`, `onSelectAll`, `selectedAll`; uses `SortLink` only for `property.isSortable`. |
| `ResourceListPagination.jsx` → `ResourceListPagination` | `{ page, perPage, total, loading, onChange, footerRef }`; `onChange(queryPatch, sourceElement)` receives string values. Page sizes: 10/25/50/100 plus the current size. |
| `ResourceRowActions.jsx` → `ResourceRowActions` | `{ recordId, menuRef, children }`; pass a `useRef(null)`. Keyboard/touch disclosure with viewport-aware popover; requires a `.splice-admin-list-table` ancestor. |
| `ResourceRecordActions.jsx` → `ResourceRecordActions` | `{ resource, record, action }`; renders supplied `record.recordActions`, excluding the current action, through AdminJS `ActionButton`. |

Current catalog configuration (inside `setup()`, using registered component IDs):

```ts
listProperties: ['id', 'title', 'license'],
properties: {
  title: {
    components: { list: listValue },
    custom: { spliceList: true, spliceName: true },
  },
  license: {
    components: { list: listValue },
    custom: { spliceList: true, spliceLinkLabel: 'View license' },
  },
},
```

`listProperties` controls order; `spliceName` links to Show; `spliceLinkLabel`
links valid HTTP(S) values. Register custom renderers with
`components: { list: componentId }` (or `show`/`edit`). Keep `type`, `isArray`,
`reference`, and visibility metadata.

**Limit:** `ResourceList` returns `null` outside the four catalog IDs,
`SearchAlias`, `ValidationJob`, and `ValidationJobConstraint`, each requiring its
metadata flag. The latter flags are `spliceSearchAliases`, `spliceValidationJobs`,
and `spliceValidationConstraints`. Adding flags to an ontology resource does
**not** enable the shared list. Keep native lists until a separately reviewed
adapter covers rows, headers, actions, and deletion.

`useCatalogListRecords.jsx` exports `useCatalogListRecords(resourceId, search)`;
it calls native `list` and returns
`records`, `loading`, `stale`, `page`, `perPage`, `total`, `sortBy`, `direction`,
and `fetchData()`. Filtering (`filters.<property>`), sorting (`sortBy`,
`direction`), and pagination (`page`, `perPage`) stay server-side. Existing list
hooks default `perPage` to 25; `ResourceList` preserves it across filter changes.
Pagination resets selection; stale reads block deletion until refreshed.

Selection uses AdminJS `useSelectedRecords(records)`, `record.bulkActions`, and
native table callbacks. `ResourceListContext.jsx` supplies row numbers only.
`NativeSelectedRecords.jsx` accepts native props; Delete Selected requires
`bulkDelete` on every selected record. `NativeActionButton.jsx` otherwise
delegates to AdminJS. Never construct permissions from labels.

## Show pages and independent card stacks

| File / export | Supported props |
| --- | --- |
| `ResourcePresentation.jsx` → `ResourcePage` | `resource`, `action`, `title`, `description`, `actions`, `children`. |
| Same → `RecordDetailsCard` | `title='Details'`, `icon='Layers'`, `details=true`, `children`, additional article attributes; `details` wraps children in `<dl>`. |
| Same → `ResourceState` | `children`, `error=false` (status or alert). |
| `ResourceShow.jsx` → `ResourceShow` | `resource`, `action`, `record`, `groups`, `title`, `description`, optional `left`, `right`, `renderValue(property)`, `renderSection(group)`, `links`. |
| `ContentRecordValue.jsx` → `ContentRecordValue` | `property`, `resource`, `record`; preserves custom Show renderers and reference navigation, handles flattened arrays/objects, dates, HTTP(S) URLs, and copyable `persistentID`/`name_identifier`. |

`contentProperties.js` exports `groupProperties(properties, schema)`, where a
schema entry is `{ id, title, fields: string[] }`. It returns nonempty groups with
`properties`, placing unmatched fields in `additional`. Pass
`resource.showProperties`. `renderSection` returns `undefined` for default
rendering; `null` renders no content.

Above 1100px, `left`/`right` group-ID arrays create separate vertical stacks;
cards expand independently. Include every group ID, including `additional`,
exactly once. Narrow layouts follow `groups` order. A `description` group uses `ContentDescription`.
`ContentShow.jsx`, `SearchAliasShow.jsx`, and `ValidationShow.jsx` demonstrate wrappers.

### Example: future Ontology Classes integration

A prospective `src/admin-panel/components/OntologyClassShow.jsx` could contain:

```jsx
import React from 'react';
import ResourceShow from './ResourceShow';
import { groupProperties } from './contentProperties';

export default function OntologyClassShow(props) {
  const groups = groupProperties(props.resource.showProperties, [
    { id: 'basic', title: 'Class', fields: ['id', 'class_uri', 'label', 'is_active'] },
    { id: 'description', title: 'Description', fields: ['description'] },
    { id: 'metadata', title: 'Notes', fields: ['comment'] },
  ]);
  return <ResourceShow {...props} key={`${props.resource.id}-${props.record.id}`}
    title={props.record.params.label || `Class #${props.record.id}`}
    description="View ontology class details." groups={groups}
    left={['basic', 'description', 'additional']} right={['metadata']} />;
}
```

Future registration in `setup()` can preserve existing options through a merge:

```ts
const ontologyShow = componentLoader.add('OntologyClassShow', './components/OntologyClassShow');
const withSharedShow = (options: ResourceOptions): ResourceOptions => ({
  ...options,
  actions: {
    ...options.actions,
    show: { ...options.actions?.show, component: ontologyShow, hideActionHeader: true },
  },
});
// Apply withSharedShow(existingResourceOptions) to the existing Classes entry.
```

For Relations, group the existing `parent_class`, `child_class`, and
`relationship_type` properties; for Aliases, `class`, `alias`, and `is_active`.
Use the adapter-supplied property paths for references. Item Classification must
keep [`ItemClassificationAdminResource.ts`](../../src/admin-panel/ItemClassificationAdminResource.ts):
its `item.persistentID` field presents numeric catalog IDs while translating the
stored foreign key and validating selections. Keep business logic in resource adapters.

## Edit / Create forms

`ContentForm.jsx` exports `ContentForm({ resource, action, record: initialRecord })`;
`action.name === 'new'` selects Create. It uses `resource.editProperties`,
AdminJS `useRecord`/`submit`, and `BasePropertyComponent where="edit"` with
`onChange={handleChange}`. Disabled paths are excluded from submitted parameters;
server errors retain values and open affected sections, including nested errors
via `propertyHasError(property, errors)` in `contentProperties.js`.

`ContentForm` has catalog-specific titles/groups; `SearchAliasForm.jsx` re-exports
its noncollapsible alias branch. For ontology forms, reuse these
`ResourcePresentation.jsx` primitives around native submission:

- `ResourceFormCard({ onSubmit, busy, children, tag, actions })`: form and disabled fieldset.
- `FormActions({ busy, onCancel, label, submitTag, locked=false })`: Cancel/submit footer.
- Section markup from `ContentForm.jsx`: `<details className="splice-content-form-section"><summary>Details</summary><div className="splice-content-form-fields">…</div></details>`.

Retain error-driven expansion, `onInvalidCapture` for collapsed required fields,
and uncertain-save protection. Layout primitives do not submit or validate.

## Deletion: two separate integrations

- **Catalogs:** `catalogDeletion.js`, `useCatalogDeletion.jsx`, and
  `CatalogDeleteConfirmation.jsx` use existing secured **POST** endpoints
  `/catalog/:id`, `/toolcatalog/:id`, `/datasetcatalog/:id`, with numeric entity
  IDs. `src/routes/catalog.ts`, `src/routes/toolsCatalog.ts`, and
  `src/routes/datasetCatalog.ts` enforce admin role plus `src/middleware/catalogMutation.ts`
  origin/JSON/CSRF checks. Native AdminJS `delete`/`bulkDelete` are disabled for
  these resources. Preserve search cleanup and partial/uncertain outcomes;
  never retry unconfirmed deletion automatically.
- **Bundles:** the shared confirmation dialog and selected-record controls call
  the protected Bundle preview and execution endpoints. The preview shows affected
  incoming declarations, and the transaction checks a fresh graph revision before
  deleting. The normal application enables Bundle administrator writes only with
  the development opt-in.
- **Search Alias and Validation:** `useNativeDeletion(resource, refresh,
  unavailable=false)` in `useNativeDeletion.jsx` previews native `delete` or
  `bulkDelete` with GET, then confirms with POST through AdminJS `ApiClient`.
  `NativeDeletePresentation({ resource, deletion })` supplies resource-specific
  warnings/previews from `nativeDeletionPresentation.js` for those three resources. Native bulk
  deletion is not transactional; keep partial-result handling. Job deletion
  cascades to its constraints.

Reusable dialog shell: `ResourceDeleteConfirmation.jsx` exports
`ResourceDeleteConfirmation({ title, warning, busy, loading, error, result,
onCancel, onConfirm, confirmLabel, children, wide=false })`, where `result` is
`{ message, error? }`. It supplies modal focus handling and disabled states,
**not deletion logic**. `CatalogDeleteConfirmation({ target, busy, onCancel,
onConfirm })` instead expects `{ title, id, platform?, warning }`.
`RecordConfirmationPreview.jsx` exports `RecordConfirmationDetails({ record,
columns, format=String })` and `SelectedRecordsPreview({ records, columns,
format=String, label='Selected records' })`; column shape is
`{ key, label, timestamp?, value?: (record) => value }`.
Ontology resources retain their existing native deletion until separately integrated.

## Values, badges, and shared styling

| File / export | Reuse |
| --- | --- |
| `ContentUrl.jsx` → `ContentUrl({ value, label, relative=false })` | Removes the scheme from display, retains full href/copy value; relative review links copy an absolute application URL. Validate external input with `httpURL(value)` from `CatalogRecordNavigation.jsx` first; `ContentUrl` does not sanitize it. |
| `CopyableValue.jsx` → `CopyableValue({ value, label, kind='ID', children })` | Pass a complete string; optional children replace display only. Clipboard feedback/error is built in; clipboard permission/secure context is browser-dependent. |
| `ContentDescription.jsx` → `ContentDescription({ children })` | Four rendered lines, See more/less only on overflow; measures wrapping on resize/font load. Use the `.splice-content-description` wrapper for existing text styling. |
| `ResourceTimestamp.jsx` → `ResourceTimestamp({ value })` | Shared timestamp display; used by list/show/confirmation renderers. |

For example, inside a shared Show card:

```jsx
<ContentUrl value="https://example.org/classes/Activity" label="Class URI" />
<CopyableValue value="Activity" label="Class identifier" />
<div className="splice-content-description"><ContentDescription>{description}</ContentDescription></div>
```

There is no generic Badge component. Reuse these CSS contracts:

- Job status: `splice-admin-job-status splice-admin-job-status-${jobStatusTone(value)}`;
  `jobStatusTone` in `validationJobs.js` returns `complete`, `failed`, `processing`, or `other`.
- Alias status: `SearchAliasListValue.jsx` uses `aliasStatus(value)` from
  `searchAliases.js`: numeric **1/0** only; other values are unknown/not recorded.
  Ontology boolean fields need their own semantics, not this numeric formatter.
- Severity: `splice-admin-finding-severity splice-admin-finding-${finding.tone}`;
  `constraintFindings(raw)` in `validationConstraints.js` returns `error`,
  `warning`, `notice`, or `unknown` tones without inventing missing severity.
  `ValidationFindings({ record, where, embedded=false })` and
  `StoredFindings({ record })` render stored constraints, not live validation.

[`src/public/css/admin-dashboard.css`](../../src/public/css/admin-dashboard.css)
is loaded once through AdminJS `assets.styles`. Reuse its classes and the setup
branding theme: system sans typography, blue `#0d6efd`, text `#172331`, muted
`#536071`, white cards, 20px card gaps, and existing 8/12/16/24px spacing.
Use `Icon` from `@adminjs/design-system` (e.g. `Eye`, `Edit`, `Copy`, `Trash2`).
Tables scroll horizontally; headers/footers wrap on mobile. Show stacks collapse
at 1100px; at 767px cards tighten, detail rows stack, and copy controls grow to
44px. URL ellipsis specifically requires the `.splice-content-details-grid`
ancestor. Keep focus styles, accessible labels, text alongside badge colors,
and reduced-motion rules. Native dialog/popover, `ResizeObserver`, and Clipboard
APIs are required; no legacy-browser fallbacks are supplied.
