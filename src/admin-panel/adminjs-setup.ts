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
import {
  addConstraintActionCatalogReferences,
  addConstraintCatalogReferences,
} from './constraint-catalog-references.js';
import { dashboardHandler } from './dashboard-data.js';
const { buildRouter } = AdminJSExpress;

export function setup() {
  AdminJS.registerAdapter({
    Database,
    Resource,
  });

  const componentLoader = new ComponentLoader();
  // Shared component reuse and integration limits: docs/admin-panel/README.md.
  const dashboard = componentLoader.add('SpliceDashboard', './components/Dashboard');
  const resourceList = componentLoader.add('SpliceResourceList', './components/ResourceList');
  const listValue = componentLoader.add('SpliceListValue', './components/ResourceListValue');
  const contentShow = componentLoader.add('SpliceContentShow', './components/ContentShow');
  const contentForm = componentLoader.add('SpliceContentForm', './components/ContentForm');
  const validationShow = componentLoader.add('SpliceValidationShow', './components/ValidationShow');
  const aliasShow = componentLoader.add('SpliceAliasShow', './components/SearchAliasShow');
  const aliasForm = componentLoader.add('SpliceAliasForm', './components/SearchAliasForm');
  componentLoader.override('ActionButton', './components/NativeActionButton');
  componentLoader.override('SelectedRecords', './components/NativeSelectedRecords');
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

  const catalogPages = {
    show: { component: contentShow, hideActionHeader: true },
    edit: { component: contentForm, hideActionHeader: true },
    new: { component: contentForm, hideActionHeader: true },
  };
  const toolsOptions = catalogOptions(['id', 'platform_name', 'url', 'license'], 'platform_name', {
    url: 'Open URL',
    license: 'View license',
  });
  const datasetOptions = catalogOptions(['id', 'title', 'resource_url', 'rights'], 'title', {
    resource_url: 'View source',
    rights: 'View rights',
  });
  const itemsResource = new SlcItemAdminResource(slc_item_catalog);
  const contentOptions = catalogOptions(['id', 'title', 'platform_name', 'license'], 'title', {
    license: 'View license',
  });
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
                title: 'Title',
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
            SearchAlias: {
              properties: {
                id: 'ID',
                term: 'Term',
                synonym: 'Synonym',
                is_active: 'Status',
                created_at: 'Created At',
                updated_at: 'Updated At',
              },
              messages: { listDescription: 'Manage alternative search terms and their associated synonyms.' },
            },
            ValidationJob: {
              properties: {
                catalog_type: 'Catalog',
                submitted_at: 'Submitted',
                status: 'Status',
                processed: 'Processed',
                saved: 'Saved',
                updated: 'Updated',
              },
              messages: { listDescription: 'Review catalog submissions and their processing results.' },
            },
            ValidationJobConstraint: {
              properties: {
                id: 'ID',
                persistentID: 'Record',
                property: 'Property',
                constraints: 'Findings',
                job_id: 'Job',
              },
              messages: { listDescription: 'Review validation findings recorded during catalog submissions.' },
            },
          },
        },
      },
    },
    resources: [
      {
        resource: itemsResource,
        options: {
          ...contentOptions,
          properties: {
            ...contentOptions.properties,
            // Presentation metadata for the entity's text and simple-array columns.
            description: { type: 'textarea' },
            ...Object.fromEntries(
              [
                'author',
                'institution',
                'keywords',
                'features',
                'programming_language',
                'natural_language',
                'protocol',
                'protocol_url',
              ].map((name) => [name, { type: 'string', isArray: true }]),
            ),
          },
          actions: {
            ...contentOptions.actions,
            show: { component: contentShow, hideActionHeader: true },
            edit: { component: contentForm, hideActionHeader: true },
            new: { component: contentForm, hideActionHeader: true },
          },
          navigation: { name: 'Catalogs', icon: 'BookOpen' },
        },
      },
      {
        resource: slc_tools_catalog,
        options: {
          ...toolsOptions,
          properties: { ...toolsOptions.properties, description: { type: 'textarea' } },
          actions: { ...toolsOptions.actions, ...catalogPages },
          navigation: { name: 'Catalogs', icon: 'Tool' },
        },
      },
      {
        resource: dataset_catalog,
        options: {
          ...datasetOptions,
          // These are existing TEXT columns, including JSON/list strings. Keep their native storage contract.
          properties: {
            ...datasetOptions.properties,
            ...Object.fromEntries(
              [
                'description',
                'data_formats',
                'data_type',
                'keywords',
                'contributors',
                'bibtex_source',
                'affiliation',
                'programming_language',
                'data_processing',
                'sample_demographics',
                'country',
                'related_publication',
                'research_question',
                'future_work',
                'fairness_score_text',
                'fairness_score',
              ].map((name) => [name, { type: 'textarea' }]),
            ),
          },
          actions: { ...datasetOptions.actions, ...catalogPages },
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
      {
        resource: SearchAlias,
        options: {
          navigation: { name: 'Ontology', icon: 'Search' },
          listProperties: ['id', 'term', 'synonym', 'is_active', 'created_at', 'updated_at'],
          showProperties: ['id', 'term', 'synonym', 'is_active', 'created_at', 'updated_at'],
          properties: Object.fromEntries(
            ['id', 'term', 'synonym', 'is_active', 'created_at', 'updated_at'].map((name) => [
              name,
              {
                components: { list: listValue },
                custom: { spliceSearchAliases: true },
              },
            ]),
          ),
          actions: {
            show: { component: aliasShow, hideActionHeader: true },
            edit: { component: aliasForm, hideActionHeader: true },
            new: { component: aliasForm, hideActionHeader: true },
            list: {
              component: resourceList,
              hideActionHeader: true,
              before: async (request: ActionRequest) => {
                request.query = { ...request.query, perPage: request.query?.perPage || 25 };
                return request;
              },
            },
          },
        },
      },
      {
        resource: ValidationJob,
        options: {
          navigation: { name: 'Validation', icon: 'CheckSquare' },
          listProperties: ['catalog_type', 'submitted_at', 'status', 'processed', 'saved', 'updated'],
          sort: { sortBy: 'submitted_at', direction: 'desc' },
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
            ...Object.fromEntries(
              ['catalog_type', 'submitted_at', 'status', 'processed', 'saved', 'updated'].map((name) => [
                name,
                {
                  components: { list: listValue },
                  custom: { spliceValidationJobs: true },
                },
              ]),
            ),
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
              component: resourceList,
              hideActionHeader: true,
              before: async (request: ActionRequest) => {
                request.query = { ...request.query, perPage: request.query?.perPage || 25 };
                return request;
              },
              after: async (response: ActionResponse) => {
                response.records = (response.records || []).map((rec: { params: Record<string, unknown> }) => {
                  rec.params.url = `/review/${encodeURIComponent(String(rec.params.id))}`;
                  return rec;
                });
                return response;
              },
            },
            show: {
              component: validationShow,
              hideActionHeader: true,
              after: async (response: ActionResponse) => {
                if (response.record) {
                  response.record.params.url = `/review/${encodeURIComponent(String(response.record.params.id))}`;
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
          listProperties: ['id', 'persistentID', 'property', 'constraints', 'job_id'],
          properties: Object.fromEntries(
            ['id', 'persistentID', 'property', 'constraints', 'job_id'].map((name) => [
              name,
              {
                components: { list: listValue },
                custom: { spliceValidationConstraints: true },
                ...(name === 'constraints'
                  ? { components: { list: listValue, show: listValue }, isSortable: false }
                  : {}),
              },
            ]),
          ),
          actions: {
            new: { isAccessible: false },
            edit: { isAccessible: false },
            show: { component: validationShow, hideActionHeader: true, after: addConstraintActionCatalogReferences },
            delete: { after: addConstraintActionCatalogReferences },
            bulkDelete: { after: addConstraintActionCatalogReferences },
            list: {
              component: resourceList,
              hideActionHeader: true,
              after: addConstraintCatalogReferences,
              before: async (request: ActionRequest) => {
                request.query = { ...request.query, perPage: request.query?.perPage || 25 };
                return request;
              },
            },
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
