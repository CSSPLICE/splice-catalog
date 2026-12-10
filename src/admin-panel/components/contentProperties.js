/** Group only properties supplied by AdminJS; unclassified properties remain accessible. */
const groups = [
  { id: 'basic', title: 'Basic Information', fields: ['id', 'title', 'catalog_type', 'persistentID', 'platform_name'] },
  { id: 'description', title: 'Description', fields: ['description'] },
  { id: 'metadata', title: 'Metadata', fields: ['keywords', 'features', 'natural_language'] },
  {
    id: 'technical',
    title: 'Technical Information',
    fields: ['iframe_url', 'programming_language', 'protocol', 'protocol_url'],
  },
  { id: 'licensing', title: 'Licensing & Attribution', fields: ['license', 'author', 'institution'] },
];
const toolsGroups = [
  { id: 'basic', title: 'Basic Information', fields: ['id', 'catalog_type', 'platform_name', 'url'] },
  { id: 'description', title: 'Description', fields: ['description'] },
  { id: 'technical', title: 'Integration & Access', fields: ['interface', 'lti_credentials'] },
  { id: 'licensing', title: 'Licensing & Contact', fields: ['license', 'contact_email'] },
];
const datasetGroups = [
  {
    id: 'basic',
    title: 'Basic Information',
    fields: ['id', 'title', 'dataset_name', 'platform', 'resource_url', 'resource_url_type'],
  },
  { id: 'description', title: 'Description', fields: ['description'] },
  {
    id: 'metadata',
    title: 'Dataset Metadata',
    fields: ['keywords', 'data_formats', 'data_type', 'programming_language', 'data_standard', 'learning_environment'],
  },
  {
    id: 'licensing',
    title: 'Rights & Attribution',
    fields: [
      'rights',
      'availability',
      'data_protection',
      'contributors',
      'publisher',
      'creator',
      'given_name',
      'family_name',
      'name_identifier',
      'affiliation',
    ],
  },
  {
    id: 'collection',
    title: 'Collection & Population',
    fields: [
      'data_collection_start_date',
      'data_collection_end_date',
      'publication_year',
      'number_of_semesters',
      'population',
      'units_number',
      'task_number',
      'sample_size',
      'sample_demographics',
      'country',
      'educational_institution',
    ],
  },
  {
    id: 'technical',
    title: 'Measurement & Processing',
    fields: ['measurement_type', 'data_processing', 'aggregation', 'aggregation_level'],
  },
  {
    id: 'research',
    title: 'Research & Publications',
    fields: [
      'bibtex_source',
      'related_publication_url',
      'related_publication',
      'research_question',
      'future_work',
      'fairness_score_text',
      'fairness_score',
    ],
  },
];
export function catalogPresentation(resource) {
  if (resource.id === 'SearchAlias') return { name: 'Search Alias', singular: 'search alias' };
  if (resource.id === 'slc_tools_catalog')
    return {
      name: 'Tools Catalog',
      singular: 'tool',
      titleField: 'platform_name',
      left: ['basic', 'description', 'licensing', 'additional'],
      right: ['technical'],
    };
  if (resource.id === 'dataset_catalog')
    return {
      name: 'Dataset Catalog',
      singular: 'dataset',
      titleField: 'title',
      left: ['basic', 'description', 'licensing', 'research', 'additional'],
      right: ['metadata', 'collection', 'technical'],
    };
  return {
    name: 'Content Catalog',
    singular: 'content',
    titleField: 'title',
    left: ['basic', 'description', 'licensing', 'additional'],
    right: ['metadata', 'technical'],
  };
}
export function contentPropertyGroups(properties, resourceId = 'slc_item_catalog') {
  const schema =
    resourceId === 'slc_tools_catalog' ? toolsGroups : resourceId === 'dataset_catalog' ? datasetGroups : groups;
  return groupProperties(properties, schema);
}
export function groupProperties(properties, schema) {
  const remaining = new Map(properties.map((property) => [property.propertyPath, property]));
  const result = schema
    .map((group) => ({
      ...group,
      properties: group.fields.flatMap((field) => {
        const property = remaining.get(field);
        remaining.delete(field);
        return property ? [property] : [];
      }),
    }))
    .filter((group) => group.properties.length);
  if (remaining.size)
    result.push({ id: 'additional', title: 'Additional Information', properties: [...remaining.values()] });
  return result;
}
export function propertyHasError(property, errors) {
  return Object.keys(errors || {}).some(
    (path) => path === property.propertyPath || path.startsWith(`${property.propertyPath}.`),
  );
}

/** Read AdminJS's flattened params without losing arrays or structured values. */
export function contentPropertyValue(params, path) {
  if (Object.hasOwn(params, path)) return params[path];
  const prefix = `${path}.`;
  const children = [
    ...new Set(
      Object.keys(params)
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length).split('.')[0]),
    ),
  ];
  if (!children.length) return undefined;
  const value = children.every((key) => /^(0|[1-9]\d*)$/.test(key)) ? [] : Object.create(null);
  for (const key of children)
    Object.defineProperty(value, key, {
      value: contentPropertyValue(params, `${path}.${key}`),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  return value;
}

/** Normalize acronym casing only in redesigned Show labels, after resource translations. */
export function showPropertyLabel(label) {
  return label.replace(/\b(id|url|uuid|uri|doi)\b/gi, (token) => token.toUpperCase());
}
