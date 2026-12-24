import type { DataSource } from 'typeorm';
import { OntologyClasses } from '../db/entities/OntologyClass.js';
import { slc_tools_catalog } from '../db/entities/SLCToolsCatalog.js';
import type { RichConstraint, Severity } from '../db/entities/ValidationJobConstraint.js';
import {
  bundleListFields,
  bundleOptionalStrings,
  bundleRequiredFields,
  isBundlePersistentID,
  type BundlePatch,
  type BundleService,
} from './BundleService.js';

export type MetadataFinding = RichConstraint & { property: string; code: string };
type Vocabulary = { platforms: ReadonlySet<string>; keywords: ReadonlySet<string> };

const recognizedTypes = new Set(['section', 'chapter', 'book']);
const programming = new Set(['Java', 'Python', 'C++', 'N/A']);
// ISO 639-1 column of the Library of Congress ISO 639 code list. Locale extensions are pending.
const languages = new Set(
  (
    'aa ab ae af ak am an ar as av ay az ba be bg bi bm bn bo br bs ca ce ch co cr cs cu cv cy da de dv dz ee el en eo es et eu ' +
    'fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz ia id ie ig ii ik io is it iu ja jv ka kg ki kj kk kl km ' +
    'kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv mg mh mi mk ml mn mr ms mt my na nb nd ne ng nl nn no nr nv ny oc oj om ' +
    'or os pa pi pl ps pt qu rm rn ro ru rw sa sc sd se sg si sk sl sm sn so sq sr ss st su sv sw ta te tg th ti tk tl tn to tr ' +
    'ts tt tw ty ug uk ur uz ve vi vo wa wo xh yi yo za zh zu'
  ).split(' '),
);

// rdfs:label values on OWL classes in SPLICE SLC_ontology_V2.2.rdf, plus the Bundle term prose.
const features = new Set([
  'Algorithm Analysis Presentation',
  'Algorithm Visualization',
  'Automata Construction Exercise',
  'Behavior Example',
  'Calculation Exercise',
  'Code Completion Problem',
  'Code Construction',
  'Code Testing Exercise',
  'Code Tracing Presentation',
  'Concept Map',
  'Construction Exercise',
  'Database Query Visualization',
  'Example + Challenge',
  'Exercise',
  'Fill In Blank Question',
  'Free Coding Problem',
  'Grammar Construction Exercise',
  'Multiple Choice Question',
  'Parsons Problem',
  'Predicting Final Result',
  'Proficiency Exercise',
  'Program Construction',
  'Programmed Instruction',
  'Proof Visualization',
  'RegEx Wrting Exercise',
  'Restricted Coding Problem',
  'Step By Step Tracing',
  'Tracing Exercise',
  'True/False Question',
  'User Supplied Data',
  'Worked Example',
  'prose',
]);

const legacyOpenDSA = {
  'Programming Language': 'programming_language',
  NaturalLanguage: 'natural_language',
} as const;
const fields = new Set<string>([
  'catalog_type',
  'persistentID',
  'contains',
  ...bundleRequiredFields,
  ...bundleOptionalStrings,
  ...bundleListFields,
]);

export async function loadBundleVocabulary(db: DataSource): Promise<Vocabulary> {
  const [tools, classes] = await Promise.all([
    db.getRepository(slc_tools_catalog).find({ select: { platform_name: true } }),
    db.getRepository(OntologyClasses).find({ select: { label: true }, where: { is_active: true } }),
  ]);
  return {
    platforms: new Set(tools.map(({ platform_name }) => platform_name)),
    keywords: new Set(classes.map(({ label }) => label)),
  };
}

function isWebURL(value: string) {
  if (!/^https?:\/\/[^/\\\s][^\\\s]*$/i.test(value)) return false;
  try {
    const url = new URL(value);
    return Boolean(url.hostname && !url.username && !url.password);
  } catch {
    return false;
  }
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function sameLanguageValues(left: unknown, right: unknown) {
  return (
    left === right ||
    (isStringArray(left) &&
      isStringArray(right) &&
      left.length === right.length &&
      left.every((entry, index) => entry === right[index]))
  );
}

export function bundleSectionFinding(
  { type, features }: Pick<BundlePatch, 'type' | 'features'>,
  declaredCount: number,
): MetadataFinding | undefined {
  if (type !== 'section' || declaredCount || features?.includes('prose')) return;
  return {
    property: 'contains',
    code: 'emptySection',
    severity: 'light-warning',
    message: 'Section has neither prose nor declared contents.',
  };
}

export function bundleSnapshotFindings(
  findings: MetadataFinding[],
  { bundle, contains }: Pick<Awaited<ReturnType<BundleService['upsert']>>, 'bundle' | 'contains'>,
) {
  const effective = findings.filter(({ code }) => code !== 'emptySection');
  const structure = bundleSectionFinding(bundle, contains.length);
  if (structure) effective.push(structure);
  for (const entry of contains) {
    if (entry.issue) {
      effective.push({
        property: 'contains',
        code: entry.issue,
        severity: 'light-warning',
        message: `Member ${entry.position + 1} “${entry.persistentID}” could not be resolved (${entry.issue}).`,
      });
    }
  }
  return effective;
}

export function parseBundleMetadata(input: Record<string, unknown>, vocabulary: Vocabulary) {
  const record = { ...input };
  const patch: BundlePatch = {};
  const findings: MetadataFinding[] = [];
  const add = (property: string, code: string, severity: Severity, message: string) => {
    findings.push({ property, code, severity, message });
  };
  const hasValidShape = (field: keyof BundlePatch) => !Object.hasOwn(record, field) || Object.hasOwn(patch, field);

  if (record.platform_name === 'OpenDSA') {
    for (const [legacy, canonical] of Object.entries(legacyOpenDSA)) {
      if (!Object.hasOwn(record, legacy)) continue;
      if (!Object.hasOwn(record, canonical)) {
        record[canonical] = record[legacy];
        add(canonical, 'legacyOpenDSA', 'notice', `Converted OpenDSA field “${legacy}” to “${canonical}”.`);
      } else if (!sameLanguageValues(record[canonical], record[legacy])) {
        add(canonical, 'conflictingAlias', 'error', `“${legacy}” conflicts with “${canonical}”.`);
      } else {
        add(
          canonical,
          'legacyOpenDSA',
          'notice',
          `Both spelling variants of “${canonical}” were supplied with the same value.`,
        );
      }
      delete record[legacy];
    }
  }

  for (const name of Object.keys(record)) {
    if (!fields.has(name)) add('record', 'unknownField', 'error', `Unrecognized Bundle field “${name}”.`);
  }
  if (record.catalog_type !== 'SLCBundle')
    add('catalog_type', 'catalogType', 'error', 'Catalog type must be SLCBundle.');
  const persistentID = isBundlePersistentID(record.persistentID) ? record.persistentID : undefined;
  if (persistentID === undefined)
    add('persistentID', 'persistentID', 'error', 'Supply a persistent ID of 1–255 characters.');

  for (const field of bundleRequiredFields) {
    const value = record[field];
    if (typeof value !== 'string' || !value.trim()) {
      add(field, 'required', 'error', `${field} must be a nonblank string.`);
    } else {
      patch[field] = value;
    }
  }
  if (patch.platform_name && !vocabulary.platforms.has(patch.platform_name)) {
    add('platform_name', 'platform', 'error', 'Platform name must match an entry in the Tools Catalog.');
  }
  if (patch.url && !isWebURL(patch.url)) add('url', 'url', 'error', 'Supply an HTTP or HTTPS Bundle URL.');

  for (const field of bundleOptionalStrings) {
    if (!Object.hasOwn(record, field)) continue;
    const value = record[field];
    if (value !== null && typeof value !== 'string') {
      add(field, 'type', 'error', `${field} must be a string or null.`);
    } else {
      patch[field] = value;
    }
  }
  if (patch.license?.trim()) {
    if (!isWebURL(patch.license)) add('license', 'url', 'error', 'Supply an HTTP or HTTPS license URL.');
  } else if (hasValidShape('license')) {
    add('license', 'missing', 'heavy-warning', 'Supply a link to the license text.');
  }
  if (!patch.type?.trim()) {
    if (hasValidShape('type')) add('type', 'missing', 'light-warning', 'Bundle type is recommended.');
  } else if (!recognizedTypes.has(patch.type)) {
    add('type', 'unknownType', 'light-warning', 'Bundle type is unrecognized.');
  }
  if (hasValidShape('description') && !patch.description?.trim()) {
    add('description', 'missing', 'light-warning', 'Supply a description.');
  }
  if (patch.type && Array.from(patch.type).length > 255)
    add('type', 'length', 'error', 'Bundle type exceeds storage length.');

  for (const field of bundleListFields) {
    if (!Object.hasOwn(record, field)) continue;
    const value = record[field];
    if (value !== null && !isStringArray(value)) {
      add(field, 'type', 'error', `${field} must be an array of strings or null.`);
    } else {
      patch[field] = value;
    }
  }

  for (const field of ['author', 'institution', 'keywords', 'natural_language'] as const) {
    if (!hasValidShape(field) || patch[field]?.some((value) => value.trim())) continue;
    const severity = field === 'keywords' ? 'heavy-warning' : field === 'natural_language' ? 'error' : 'light-warning';
    add(field, 'missing', severity, `Supply at least one value for ${field}.`);
  }

  for (const [field, vocabularySet, severity] of [
    ['keywords', vocabulary.keywords, 'light-warning'],
    ['features', features, 'light-warning'],
    ['programming_language', programming, 'error'],
    ['natural_language', languages, 'error'],
  ] as const) {
    for (const value of new Set(patch[field] ?? [])) {
      if (!vocabularySet.has(value)) add(field, 'vocabulary', severity, `Unrecognized ${field} value “${value}”.`);
    }
  }

  if (Object.hasOwn(record, 'contains')) {
    const value = record.contains;
    if (!Array.isArray(value) || !value.every(isBundlePersistentID)) {
      add('contains', 'type', 'error', 'Contains must be an array of valid persistent IDs.');
    } else {
      patch.contains = value;
    }
  }
  if (hasValidShape('contains') && hasValidShape('features')) {
    const structure = bundleSectionFinding(patch, patch.contains?.length ?? 0);
    if (structure) findings.push(structure);
  }
  return { persistentID, patch, findings };
}

/** Supply a separately authorized probe. The upload path runs with no external Bundle URL checks. */
export async function checkBundleLicense(
  license: BundlePatch['license'],
  probe: (url: string) => Promise<boolean>,
): Promise<MetadataFinding[]> {
  if (!license || !isWebURL(license)) return [];
  let reachable = false;
  try {
    reachable = await probe(license);
  } catch {
    // Probe failures have the same validation response as an unreachable URL.
  }
  if (reachable) return [];
  return [
    { property: 'license', code: 'unreachable', severity: 'heavy-warning', message: 'The license URL is unreachable.' },
  ];
}
