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

  const catalogOptions: ResourceOptions = {
    actions: {
      delete: { isAccessible: false, isVisible: false },
      bulkDelete: { isAccessible: false, isVisible: false },
      list: {
        before: async (request) => {
          if (request.query && !request.query.perPage) {
            request.query.perPage = 100;
          }
          return request;
        },
      },
    },
  };

  const componentLoader = new ComponentLoader();
  const dashboard = componentLoader.add('SpliceDashboard', './components/Dashboard');
  componentLoader.override('SidebarBranding', './components/SidebarBranding');
  componentLoader.override('SidebarResourceSection', './components/SidebarResourceSection');
  componentLoader.override('SidebarFooter', './components/SidebarFooter');
  componentLoader.override('TopBar', './components/TopBar');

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
        },
      },
    },
    resources: [
      {
        resource: itemsResource,
        options: { ...catalogOptions, navigation: { name: 'Catalogs', icon: 'BookOpen' } },
      },
      {
        resource: slc_tools_catalog,
        options: { ...catalogOptions, navigation: { name: 'Catalogs', icon: 'Tool' } },
      },
      {
        resource: dataset_catalog,
        options: { ...catalogOptions, navigation: { name: 'Catalogs', icon: 'Database' } },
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
