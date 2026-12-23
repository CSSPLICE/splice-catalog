export const bundleMetadata = {
  catalog_type: 'SLCBundle',
  title: 'Synthetic bundle',
  platform_name: 'Synthetic platform',
  url: 'https://example.invalid/bundles',
};

export const contentMetadata = {
  catalog_type: 'SLCItem',
  persistentID: 'urn:test:content:exercise',
  title: 'Synthetic exercise',
  platform_name: 'Synthetic platform',
};

const bundle = (name, type) => ({ ...bundleMetadata, persistentID: `urn:test:bundle:${name}`, title: name, type });

export const bundleFixtures = {
  book: bundle('book', 'book'),
  otherBook: bundle('other-book', 'book'),
  chapter: bundle('chapter', 'chapter'),
  otherChapter: bundle('other-chapter', 'chapter'),
  section: bundle('section', 'section'),
  otherSection: bundle('other-section', 'section'),
  prose: { ...bundle('prose', 'section'), features: ['prose'] },
  unclassified: bundle('unclassified', null),
};

// Insert out of display order to exercise position-based retrieval.
export const membershipFixtures = [
  { parent: 'book', position: 2, bundle: 'otherChapter' },
  { parent: 'book', position: 0, bundle: 'chapter' },
  { parent: 'otherBook', position: 0, bundle: 'chapter' },
  { parent: 'chapter', position: 1, bundle: 'prose' },
  { parent: 'chapter', position: 0, bundle: 'section' },
  { parent: 'otherChapter', position: 0, bundle: 'section' },
  { parent: 'otherChapter', position: 1, bundle: 'otherSection' },
  { parent: 'section', position: 1, declaredID: 'urn:test:content:missing', expectedCatalog: 'SLCItem' },
  { parent: 'section', position: 0, content: true },
  { parent: 'otherSection', position: 0, content: true },
  { parent: 'unclassified', position: 0, declaredID: 'urn:test:unknown:missing' },
];
