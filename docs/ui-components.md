# Catalog UI components

Content, Tools, Dataset, and Bundles share the AdminJS list and the public EJS
partials within their respective frontends. Start with an existing catalog page
and keep resource-specific fields and request handling in its adapter.

## AdminJS

Components live in [src/admin-panel/components/](../src/admin-panel/components/).
Import child components with a relative path. Register page components in
[adminjs-setup.ts](../src/admin-panel/adminjs-setup.ts) using `ComponentLoader`.
See the [AdminJS reuse guide](admin-panel/README.md) for registration and resource options.

| Component | Use |
| --- | --- |
| `ResourceList.jsx` | Pass AdminJS `resource` and `action`. It supplies the list header, toolbar, table, result count, and loading, empty, and retry states. |
| `ResourceListRecord.jsx`, `ResourceListTableHeader.jsx`, `ResourceListValue.jsx` | Configure columns through AdminJS list properties. The shared components render row details, sortable headers, and values. |
| `ResourceRowActions.jsx` | Pass `recordId`, a `useRef(null)` as `menuRef`, and action children. Use it inside `.splice-admin-list-table` for keyboard and touch support and viewport-aware placement. |
| `ResourceListPagination.jsx` | Pass `page`, `perPage`, `total`, `loading`, and `onChange`. The list hook owns the request and URL state. |
| `ResourcePresentation.jsx` | Import `ResourcePage` for detail or form headers, `ResourceFormCard` for forms, and `ResourceState` for status or error messages. |
| `Dashboard.jsx`, `AdminNavigation.jsx` | Dashboard renders four cards from the `catalogs` array. Use that configuration for card metadata and links. |
| `CatalogDeleteConfirmation.jsx`, `ResourceDeleteConfirmation.jsx` | Pass the current target or preview and cancel and confirm callbacks. The deletion hooks own the requests, loading states, and outcomes. |

### Catalog row actions

Use actions supplied by AdminJS. For a catalog-specific action, register it with
its own `isAccessible` and `isVisible` rules, then render it through
`ActionButton` when it appears in `record.recordActions`.

```jsx
import { ActionButton } from 'adminjs';
import { Icon } from '@adminjs/design-system';

const history = record.recordActions.find(({ name }) => name === 'history');
return history && (
  <ActionButton action={history} resourceId={resource.id} recordId={record.id}>
    <a><Icon icon="Clock" /> History</a>
  </ActionButton>
);
```

The shared list renders View and Edit as links and Delete as a button with
`splice-admin-catalog-delete`. Keep the Delete button last so its divider
separates it from navigation.

Content, Tools, and Dataset use `useCatalogDeletion`. Bundles use
`NativeActionButton` and `useNativeDeletion` to open the protected Bundle
preview and submit its confirmation. Preserve each handler and enforce all
permissions on the server.

## Public catalog pages

Use EJS includes from [src/views/partials/](../src/views/partials/) and load
[style.css](../src/public/css/style.css). Keep public actions in EJS and the
catalog’s browser script.

| Partial | Use |
| --- | --- |
| `head.ejs`, `header.ejs` | Shared document metadata, global search, catalog links, and account controls. Pass the page title to the head. |
| `catalog-row-actions.ejs` | Pass `item` and a unique `actionId`. Use `catalogActions` for catalog routes or pass explicit `catalogViewURL` and authorized `catalogEditURL` values. |
| `catalog-results-settings.ejs`, `catalog-pagination.ejs` | Use shared counts, page sizes, and navigation with `src/public/js/catalog-pagination.js`. The catalog adapter owns filters and data requests. |
| `catalog-admin-toolbar.ejs`, `catalog-delete-button.ejs` | Tools and Dataset share an admin toolbar. Content and Bundles compose the Delete control with their filter and download controls. |
| `catalog-delete-dialog.ejs` | Use the shared Bootstrap dialog with the catalog’s existing confirmation workflow. Render administrative controls only for authorized sessions. |

```ejs
<%- include('../partials/catalog-results-settings') %>
<%- include('../partials/catalog-pagination', { paginationLabel: 'Example catalog' }) %>
```

Wrap wide tables in `.catalog-table-scroll` with a labelled region. Preserve
each catalog’s columns, data source, and loading and empty messages. Keep
destructive confirmation and permission checks with the existing routes and services.

## Design conventions

AdminJS uses the system sans-serif stack and scoped styles in
[admin-dashboard.css](../src/public/css/admin-dashboard.css). Use the existing
icons and styles for blue navigation (`#0d6efd`), red destructive actions
(`#c52c3a`), light borders, and visible keyboard focus.

The public pages use Bootstrap’s system font and SPLICE’s shared styles. Reuse
existing button variants, spacing utilities, and CSS tokens. Keep click targets
and keyboard focus usable on narrow screens and within scrolling tables.

## Phase 9 candidates

- Share the AdminJS list and detail header markup after checking heading IDs, focus, and busy states. Both already use the same heading styles.
- Keep the dashboard card rendered from its shared configuration. Extract a separate card only when a second surface needs it.
- Review public toolbar, table layout, and state markup together. Content loads results interactively, Bundles paginates on the server, and Tools and Dataset use their own table adapters.
- Review the two AdminJS delete dialog shells once each flow’s preview, confirmation, cancellation, and error states can be preserved in one shell.
