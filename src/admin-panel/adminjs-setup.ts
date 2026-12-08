import { slc_item_catalog } from '../db/entities/SLCItemCatalog.js';
import { slc_tools_catalog } from '../db/entities/SLCToolsCatalog.js';
import { dataset_catalog } from '../db/entities/DatasetCatalog.js';
import { OntologyClasses } from '../db/entities/OntologyClass.js';
import { OntologyRelations } from '../db/entities/OntologyRelation.js';
import { OntologyAliases } from '../db/entities/OntologyAlias.js';
import { ItemClassification } from '../db/entities/ItemClassification.js';
import { SearchAlias } from '../db/entities/SearchAlias.js';
import { ValidationJob } from '../db/entities/ValidationJob.js';
import { ValidationJobConstraint } from '../db/entities/ValidationJobConstraint.js';
import { AdminJS, ComponentLoader, ResourceOptions, ActionRequest, ActionResponse } from 'adminjs';
import { Database, Resource } from '@adminjs/typeorm';
import AdminJSExpress from '@adminjs/express';
import { SlcItemAdminResource } from './SlcItemAdminResource.js';
import { ItemClassificationAdminResource } from './ItemClassificationAdminResource.js';
import { dashboardHandler } from './dashboard-data.js';
const { buildRouter } = AdminJSExpress;

function buildOrigin(request: ActionRequest): string {
  const headers = (request as unknown as { headers?: Record<string, string | string[] | undefined> }).headers || {};
  const protoHeader = headers['x-forwarded-proto'];
  const proto = (Array.isArray(protoHeader) ? protoHeader[0] : protoHeader) || 'http';
  const hostHeader = headers['x-forwarded-host'] || headers['host'];
  const host = (Array.isArray(hostHeader) ? hostHeader[0] : hostHeader) || 'localhost';
  return `${proto}://${host}`;
}

export function setup() {
  AdminJS.registerAdapter({
    Database,
    Resource,
  });

  const componentLoader = new ComponentLoader();
  const dashboard = componentLoader.add('SpliceDashboard', './components/Dashboard');
  const resourceList = componentLoader.add('SpliceResourceList', './components/ResourceList');
  const listValue = componentLoader.add('SpliceListValue', './components/ResourceListValue');
  componentLoader.override('RecordInList', './components/ResourceListRecord');
  componentLoader.override('RecordsTableHeader', './components/ResourceListTableHeader');
  componentLoader.override('SidebarBranding', './components/SidebarBranding');
  componentLoader.override('SidebarResourceSection', './components/SidebarResourceSection');
  componentLoader.override('SidebarFooter', './components/SidebarFooter');
  componentLoader.override('TopBar', './components/TopBar');

  // Presentation metadata opts all catalogs into the same list, without replacing native handlers.
  const catalogOptions = (columns: string[], nameProperty: string, links: Record<string, string>): ResourceOptions => ({
    listProperties: columns,
    properties: Object.fromEntries(
      columns.map((name) => [
        name,
        {
          components: { list: listValue },
          custom: { spliceList: true, spliceName: name === nameProperty, spliceLinkLabel: links[name] },
        },
      ]),
    ),
    actions: {
      delete: { isAccessible: false, isVisible: false },
      bulkDelete: { isAccessible: false, isVisible: false },
      list: {
        component: resourceList,
        hideActionHeader: true,
        before: async (request: ActionRequest) => {
          request.query = { ...request.query, perPage: request.query?.perPage || 25 };
          return request;
        },
      },
    },
  });

  const itemsResource = new SlcItemAdminResource(slc_item_catalog);
  const adminJs = new AdminJS({
    componentLoader,
    dashboard: { component: dashboard, handler: dashboardHandler },
    branding: {
      companyName: 'SPLICE',
      logo: false,
      withMadeWithLove: false,
      theme: {
        colors: { primary100: '#0d6efd', sidebar: '#ffffff', bg: '#f5f7fb', grey100: '#172331' },
      },
    },
    assets: { styles: ['/css/admin-dashboard.css'] },
    locale: {
      language: 'en',
      translations: {
        en: {
          labels: {
            slc_item_catalog: 'Content Catalog',
            slc_tools_catalog: 'Tools Catalog',
            dataset_catalog: 'Dataset Catalog',
            OntologyClasses: 'Ontology Classes',
            OntologyRelations: 'Ontology Relations',
            OntologyAliases: 'Ontology Aliases',
            ItemClassification: 'Item Classification',
            SearchAlias: 'Search Alias',
            ValidationJob: 'Validation Jobs',
            ValidationJobConstraint: 'Validation Constraints',
          },
          resources: {
            slc_tools_catalog: {
              properties: { id: 'ID', platform_name: 'Platform Name', url: 'URL', license: 'License' },
              messages: { listDescription: 'Manage learning tools, platforms, and associated metadata.' },
            },
            dataset_catalog: {
              properties: {
                id: 'ID',
                title: 'Dataset Name',
                dataset_name: 'Dataset Name',
                resource_url: 'Source',
                rights: 'Rights',
              },
              messages: { listDescription: 'Manage research datasets, sources, and usage rights.' },
            },
            slc_item_catalog: {
              properties: { id: 'ID', title: 'Title', platform_name: 'Platform', license: 'License' },
              messages: {
                listDescription: 'Manage Smart Learning Content and associated metadata.',
              },
            },
          },
        },
      },
    },
    resources: [
      {
        resource: itemsResource,
        options: {
          ...catalogOptions(['id', 'title', 'platform_name', 'license'], 'title', { license: 'View license' }),
          navigation: { name: 'Catalogs', icon: 'BookOpen' },
        },
      },
      {
        resource: slc_tools_catalog,
        options: {
          ...catalogOptions(['id', 'platform_name', 'url', 'license'], 'platform_name', {
            url: 'Open URL',
            license: 'View license',
          }),
          navigation: { name: 'Catalogs', icon: 'Tool' },
        },
      },
      {
        resource: dataset_catalog,
        options: {
          ...catalogOptions(['id', 'title', 'resource_url', 'rights'], 'title', {
            resource_url: 'View source',
            rights: 'View rights',
          }),
          navigation: { name: 'Catalogs', icon: 'Database' },
        },
      },
      { resource: OntologyClasses, options: { navigation: { name: 'Ontology', icon: 'Layers' } } },
      { resource: OntologyRelations, options: { navigation: { name: 'Ontology', icon: 'GitBranch' } } },
      { resource: OntologyAliases, options: { navigation: { name: 'Ontology', icon: 'Tag' } } },
      {
        resource: new ItemClassificationAdminResource(ItemClassification, itemsResource),
        options: { navigation: { name: 'Ontology', icon: 'List' } },
      },
      { resource: SearchAlias, options: { navigation: { name: 'Ontology', icon: 'Search' } } },
      {
        resource: ValidationJob,
        options: {
          navigation: { name: 'Validation', icon: 'CheckSquare' },
          listProperties: [
            'id',
            'submitted_at',
            'status',
            'catalog_type',
            'total',
            'processed',
            'saved',
            'updated',
            'url',
          ],
          showProperties: [
            'id',
            'url',
            'submitted_at',
            'status',
            'catalog_type',
            'total',
            'processed',
            'saved',
            'updated',
          ],
          properties: {
            url: {
              type: 'string',
              isVirtual: true,
              isVisible: { list: true, show: true, edit: false, filter: false },
            },
          },
          actions: {
            new: { isAccessible: false },
            edit: { isAccessible: false },
            list: {
              after: async (response: ActionResponse, request: ActionRequest) => {
                const origin = buildOrigin(request);
                response.records = (response.records || []).map((rec: { params: Record<string, unknown> }) => {
                  rec.params.url = `${origin}/review/${rec.params.id}`;
                  return rec;
                });
                return response;
              },
            },
            show: {
              after: async (response: ActionResponse, request: ActionRequest) => {
                const origin = buildOrigin(request);
                if (response.record) {
                  response.record.params.url = `${origin}/review/${response.record.params.id}`;
                }
                return response;
              },
            },
          },
        },
      },
      {
        resource: ValidationJobConstraint,
        options: {
          navigation: { name: 'Validation', icon: 'CheckSquare' },
          actions: {
            new: { isAccessible: false },
            edit: { isAccessible: false },
          },
        },
      },
    ],
    rootPath: '/admin',
  });

  // Rebuild custom components during development instead of serving a stale cached bundle.
  if (process.env.NODE_ENV !== 'production') {
    void adminJs.watch();
  }

  return buildRouter(adminJs);
}
