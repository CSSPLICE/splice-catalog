type Section = {
  type: 'section';
  title: string;
  description: string;
  content?: readonly string[];
  reading?: string[];
};
type Chapter = {
  type: 'chapter';
  title: string;
  description: string;
  children: string[];
};
type Book = {
  type: 'book';
  title: string;
  description: string;
  format: 'Textbook' | 'Presentation slides' | 'Course notes';
  keywords: string[];
  children: string[];
};
type DemoEntry = Book | Chapter | Section;

export const demoBook = 'data-structures-in-practice';
export const demoPath = '/bundlecatalog/demo/';

const slides = 'lecture-slides';
const notes = 'course-notes';

// Verified against the development Content Catalog. Numeric IDs are resolved at read time.
const content = {
  stackPushVisual: 'https://opendsax.cs.vt.edu/OpenDSA/Metadata/inlineav/List/astackPushCON.html',
  stackPush: 'https://opendsax.cs.vt.edu/OpenDSA/Exercises/List/AstackPushPRO.html',
  stackPop: 'https://opendsax.cs.vt.edu/OpenDSA/Exercises/List/AstackPopPRO.html',
  queueVisual: 'https://opendsax.cs.vt.edu/OpenDSA/Metadata/inlineav/List/aqueueCircularCON.html',
  enqueue: 'https://opendsax.cs.vt.edu/OpenDSA/Exercises/List/AqueueEnqueuePRO.html',
  dequeue: 'https://opendsax.cs.vt.edu/OpenDSA/Exercises/List/AqueueDequeuePRO.html',
  linearReview: 'https://opendsax.cs.vt.edu/OpenDSA/Exercises/List/StackQSumm.html',
  preorderVisual: 'https://opendsax.cs.vt.edu/OpenDSA/Metadata/inlineav/Binary/preorderCON.html',
  preorder: 'https://opendsax.cs.vt.edu/OpenDSA/AV/Binary/btTravPreorderPRO.html',
  treeSearch: 'https://opendsax.cs.vt.edu/OpenDSA/AV/Binary/BSTsearchPRO.html',
  insertionVisual: 'https://opendsax.cs.vt.edu/OpenDSA/AV/Sorting/insertionsortAV.html',
  insertion: 'https://opendsax.cs.vt.edu/OpenDSA/Exercises/Sorting/InssortPRO.html',
  quicksortVisual: 'https://opendsax.cs.vt.edu/OpenDSA/AV/Sorting/quicksortAV.html',
  quicksort: 'https://opendsax.cs.vt.edu/OpenDSA/AV/Sorting/quicksortPRO.html',
};

const textbook: Book = {
  type: 'book',
  title: 'Data Structures in Practice',
  description:
    'A CS2 textbook prototype. Follow stacks, queues, binary trees, and sorting from a worked example to practice with existing OpenDSA activities.',
  format: 'Textbook',
  keywords: ['Stacks', 'Queues', 'Binary trees', 'Sorting'],
  children: ['stacks-chapter', 'queues-chapter', 'trees-chapter', 'sorting-chapter'],
};

// These illustrative declarations are read-only and separate from provider Bundle memberships.
const entries: Record<string, DemoEntry> = {
  [demoBook]: textbook,
  'stacks-chapter': {
    type: 'chapter',
    title: '1. Stacks',
    description: 'Trace last-in, first-out operations and track how an array-based stack changes.',
    children: ['stack-operations', 'trace-notation'],
  },
  'stack-operations': {
    type: 'section',
    title: '1.1 Push and pop',
    description: 'Watch the stack grow, then practice updating its top on push and pop.',
    content: [content.stackPushVisual, content.stackPush, content.stackPop],
  },
  'trace-notation': {
    type: 'section',
    title: 'Recording and comparing traces',
    description: 'A shared section for tracking changes to a stack or queue after each operation.',
    reading: [
      'Write down the starting state, the operation, and the new state. Record which item leaves as well as what remains. Compare what happens when you remove the next item from a stack and from a queue.',
    ],
    content: [content.stackPush, content.linearReview],
  },
  'queues-chapter': {
    type: 'chapter',
    title: '2. Queues',
    description: 'Follow first-in, first-out operations and see how circular queues reuse array positions.',
    children: ['queue-operations', 'trace-notation', 'choosing-a-structure'],
  },
  'queue-operations': {
    type: 'section',
    title: '2.1 Enqueue and dequeue',
    description: 'See how an array-backed queue wraps around, then trace its insertions and removals.',
    content: [content.queueVisual, content.enqueue, content.dequeue],
  },
  'choosing-a-structure': {
    type: 'section',
    title: '2.3 Choosing a structure',
    description: 'Reading for comparing the order of operations in common applications.',
    reading: [
      'Use a stack when the newest item should come out first, as in undo history. In a print queue, the oldest waiting job should be served first.',
      'Before choosing, ask which item should leave after two arrivals. That single question distinguishes the two access patterns.',
    ],
  },
  'trees-chapter': {
    type: 'chapter',
    title: '3. Binary trees',
    description: 'Read recursive traversal traces and use the binary search tree ordering rule.',
    children: ['tree-traversal', 'tree-search'],
  },
  'tree-traversal': {
    type: 'section',
    title: '3.1 Traversal order',
    description: 'Follow a preorder traversal and practice choosing the next node.',
    content: [content.preorderVisual, content.preorder],
  },
  'tree-search': {
    type: 'section',
    title: '3.2 Search paths',
    description: 'Use comparisons to decide which subtree could contain the target key.',
    content: [content.treeSearch],
  },
  'sorting-chapter': {
    type: 'chapter',
    title: '4. Sorting',
    description: 'Compare building a sorted prefix with partitioning an array.',
    children: ['insertion-sort', 'quicksort'],
  },
  'insertion-sort': {
    type: 'section',
    title: '4.1 Insertion sort',
    description: 'Trace how each insertion extends the sorted prefix.',
    content: [content.insertionVisual, content.insertion],
  },
  quicksort: {
    type: 'section',
    title: '4.2 Quicksort',
    description: 'Follow partitioning around a pivot and practice sorting the resulting subarrays.',
    content: [content.quicksortVisual, content.quicksort],
  },
  [slides]: {
    type: 'book',
    title: 'Data Structures in Practice — Lecture Slides',
    description: 'Illustrative slide outlines and visual demonstrations for classroom walkthroughs.',
    format: 'Presentation slides',
    keywords: ['Stacks', 'Queues', 'Binary trees', 'Sorting'],
    children: ['slides-linear', 'slides-algorithms'],
  },
  'slides-linear': {
    type: 'chapter',
    title: '1. Linear structures slide deck',
    description: 'Use these short slide outlines to introduce the stack top and queue front.',
    children: ['slides-stacks', 'slides-queues'],
  },
  'slides-stacks': {
    type: 'section',
    title: '1.1 Stack operations slides',
    description: 'A short slide outline for demonstrating push and pop.',
    reading: [
      'Slide 1. Identify the top position and mark the next free array slot.',
      'Slide 2. Push a new value. Predict the top position before revealing the new state.',
    ],
    content: [content.stackPushVisual],
  },
  'slides-queues': {
    type: 'section',
    title: '1.2 Circular queue slides',
    description: 'An outline for demonstrating array wraparound.',
    reading: [
      'Slide 1. Draw the queue with its front and rear indices.',
      'Slide 2. Advance the rear index past the last slot. Compare the logical queue order with the physical array order.',
    ],
    content: [content.queueVisual],
  },
  'slides-algorithms': {
    type: 'chapter',
    title: '2. Traversal and sorting slide deck',
    description: 'Compare local decisions in traversals and array algorithms.',
    children: ['slides-trees', 'slides-sorting'],
  },
  'slides-trees': {
    type: 'section',
    title: '2.1 Preorder traversal slides',
    description: 'Pause after visiting the root and have learners choose the next node.',
    content: [content.preorderVisual],
  },
  'slides-sorting': {
    type: 'section',
    title: '2.2 Sorting decisions slides',
    description: 'Compare inserting into a sorted prefix with partitioning around a pivot.',
    content: [content.insertionVisual, content.quicksortVisual],
  },
  [notes]: {
    type: 'book',
    title: 'Data Structures in Practice — Course Notes',
    description: 'Illustrative reading notes and guided review for the textbook topics.',
    format: 'Course notes',
    keywords: ['Stacks', 'Queues', 'Binary trees', 'Sorting'],
    children: ['notes-foundations', 'notes-algorithms'],
  },
  'notes-foundations': {
    type: 'chapter',
    title: '1. Structure invariants',
    description: 'State the property each operation must preserve.',
    children: ['notes-linear', 'notes-trees'],
  },
  'notes-linear': {
    type: 'section',
    title: '1.1 Stack and queue invariants',
    description: 'Reading on the relationship between an interface and its representation.',
    reading: [
      'An array-based stack needs an index to identify its top. A circular queue also needs enough information to distinguish full from empty when its indices coincide.',
    ],
  },
  'notes-trees': {
    type: 'section',
    title: '1.2 The search-tree invariant',
    description: 'Reading on turning a comparison into a smaller search problem.',
    reading: [
      'With distinct keys, all keys in the left subtree are smaller than the root key, and all keys in the right subtree are larger. A comparison rules out one subtree at every step.',
    ],
    content: [content.treeSearch],
  },
  'notes-algorithms': {
    type: 'chapter',
    title: '2. Sorting invariants',
    description: 'Describe which parts of an array are already organized during sorting.',
    children: ['notes-insertion', 'notes-partition'],
  },
  'notes-insertion': {
    type: 'section',
    title: '2.1 The sorted prefix',
    description: 'Reading and practice for explaining one pass of insertion sort.',
    reading: [
      'Before each pass, everything to the left of the current item is sorted. Shift larger items right to make room while preserving the order within that prefix.',
    ],
    content: [content.insertion],
  },
  'notes-partition': {
    type: 'section',
    title: '2.2 The partition boundary',
    description: 'Reading on what partitioning accomplishes before the recursive calls.',
    reading: [
      'After partitioning, values on opposite sides of the pivot satisfy the partition rule. Each side still needs to be sorted, so the pivot boundary divides the remaining work.',
    ],
  },
};

const metadata = {
  platform_name: 'SPLICE Prototype',
  author: ['Illustrative teaching team'],
  institution: ['Example computer science department'],
  natural_language: ['en'],
  programming_language: ['Java'],
};

// Demo-only associations. Each pair is explicit, including shared scopes and materials.
const companionAssociations: ReadonlyArray<{
  material: string;
  format: 'Presentation slides' | 'Course notes';
  supports: readonly string[];
}> = [
  { material: slides, format: 'Presentation slides', supports: [demoBook] },
  { material: notes, format: 'Course notes', supports: [demoBook] },
  { material: 'slides-stacks', format: 'Presentation slides', supports: ['stacks-chapter', 'stack-operations'] },
  { material: 'slides-queues', format: 'Presentation slides', supports: ['queues-chapter', 'queue-operations'] },
  {
    material: 'notes-linear',
    format: 'Course notes',
    supports: ['stack-operations', 'queue-operations', 'trace-notation'],
  },
  { material: 'slides-trees', format: 'Presentation slides', supports: ['trees-chapter', 'tree-traversal'] },
  { material: 'notes-trees', format: 'Course notes', supports: ['tree-search'] },
];

function demoLink(slug: string) {
  const entry = entries[slug];
  const href = demoPath + slug;
  const hasChildren = entry.type === 'section' ? !!entry.content?.length : entry.children.length > 0;
  return {
    title: entry.title,
    type: entry.type,
    href,
    childrenURL: hasChildren ? href + '/contents' : null,
  };
}

function relatedMaterials(slug: string) {
  return companionAssociations
    .filter(({ supports }) => supports.includes(slug))
    .map(({ material, format }) => ({
      ...demoLink(material),
      format,
    }));
}

export const demoCatalogEntry = {
  ...textbook,
  title: textbook.title + ' (Prototype)',
  platform_name: metadata.platform_name,
  href: demoPath + demoBook,
};

export function getDemoBundle(slug: string) {
  if (!Object.hasOwn(entries, slug)) return null;
  const entry = entries[slug];
  const related = relatedMaterials(slug);
  const association = companionAssociations.find(({ material }) => material === slug);
  return {
    entry: {
      ...metadata,
      ...entry,
      format: entry.type === 'book' ? entry.format : association?.format,
      keywords: entry.type === 'book' ? entry.keywords : null,
    },
    children:
      entry.type === 'section'
        ? []
        : entry.children.map((child) => ({
            ...demoLink(child),
            related: relatedMaterials(child),
          })),
    contentIDs: entry.type === 'section' ? (entry.content ?? []) : [],
    parents: Object.keys(entries)
      .filter((key) => {
        const parent = entries[key];
        return parent.type !== 'section' && parent.children.includes(slug);
      })
      .map(demoLink),
    related,
    supportedScopes: (association?.supports ?? []).map(demoLink),
  };
}

export function demoContentParents(persistentID: string) {
  return Object.keys(entries)
    .filter((key) => {
      const section = entries[key];
      return section.type === 'section' && section.content?.includes(persistentID);
    })
    .map(demoLink);
}

const legacyContentLinks: ReadonlyMap<string, string> = new Map([
  ['trace-a-stack', content.stackPushVisual],
  ['predict-the-stack-top', content.stackPush],
  ['trace-a-queue', content.queueVisual],
  ['predict-the-queue-front', content.enqueue],
]);

export function legacyDemoContentID(slug: string) {
  return legacyContentLinks.get(slug);
}
