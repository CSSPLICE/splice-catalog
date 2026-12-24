import React from 'react';
import { Icon } from '@adminjs/design-system';

export const catalogs = [
  {
    key: 'content',
    id: 'slc_item_catalog',
    title: 'Content Catalog',
    description: 'Smart Learning Content (SLC)',
    icon: 'BookOpen',
    href: '/catalog/',
  },
  {
    key: 'tools',
    id: 'slc_tools_catalog',
    title: 'Tools Catalog',
    description: 'SLC delivery systems and tools',
    icon: 'Tool',
    href: '/toolcatalog/',
  },
  {
    key: 'dataset',
    id: 'dataset_catalog',
    title: 'Dataset Catalog',
    description: 'CS education datasets',
    icon: 'Database',
    href: '/datasetcatalog/',
  },
  {
    key: 'bundles',
    id: 'slc_bundle_catalog',
    title: 'Bundles Catalog',
    description: 'Books, chapters, sections, and their contents',
    icon: 'Layers',
    href: '/admin/resources/slc_bundle_catalog',
  },
];

export const quickTools = [
  {
    title: 'Ontology',
    description: 'Classes, relations, and aliases',
    icon: 'Layers',
    href: '/admin/resources/OntologyClasses',
  },
  {
    title: 'Validation Jobs',
    description: 'Manage validation records',
    icon: 'CheckSquare',
    href: '/admin/resources/ValidationJob',
  },
  {
    title: 'Usage Statistics',
    description: 'Catalog usage analytics',
    icon: 'BarChart2',
    href: '/admin/usage-statistics',
    external: true,
  },
  {
    title: 'Item Classification',
    description: 'Manage content classifications',
    icon: 'List',
    href: '/admin/resources/ItemClassification',
  },
];

export function AdminIcon({ name, size = 20, className = '' }) {
  return (
    <span className={`splice-admin-icon ${className}`} aria-hidden="true">
      <Icon icon={name} size={size} />
    </span>
  );
}
