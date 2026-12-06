import { isURL, maxLength } from 'class-validator';
import type { dataset_catalog } from '../db/entities/DatasetCatalog.js';
import { safeCatalogURL } from '../utils/catalogRendering.js';

// Match the migration's actual nullable VARCHAR/TEXT/INT columns. Array
// annotations on DatasetCatalog are not serialization instructions for TEXT.
export const DATASET_EDIT_SCHEMA = {
  title: { label: 'Title', kind: 'short', required: true },
  platform: { label: 'Platform', kind: 'short' },
  dataset_name: { label: 'Dataset Name', kind: 'short' },
  description: { label: 'Description', kind: 'text' },
  data_formats: { label: 'Data Formats', kind: 'list' },
  data_type: { label: 'Data Type', kind: 'list' },
  keywords: { label: 'Keywords', kind: 'list' },
  contributors: { label: 'Contributors', kind: 'contributors' },
  publisher: { label: 'Publisher', kind: 'short' },
  resource_url: { label: 'Resource URL', kind: 'url' },
  resource_url_type: { label: 'Resource Type', kind: 'short' },
  bibtex_source: { label: 'BibTeX Source', kind: 'text' },
  creator: { label: 'Creator', kind: 'short' },
  given_name: { label: 'Given Name', kind: 'short' },
  family_name: { label: 'Family Name', kind: 'short' },
  name_identifier: { label: 'Name Identifier', kind: 'short' },
  affiliation: { label: 'Affiliation', kind: 'text' },
  availability: { label: 'Availability', kind: 'short' },
  rights: { label: 'Rights', kind: 'short' },
  programming_language: { label: 'Programming Language', kind: 'list' },
  data_collection_start_date: { label: 'Collection Start Date', kind: 'date' },
  data_collection_end_date: { label: 'Collection End Date', kind: 'date' },
  publication_year: { label: 'Publication Year', kind: 'year' },
  number_of_semesters: { label: 'Number of Semesters', kind: 'integer' },
  data_protection: { label: 'Data Protection', kind: 'short' },
  measurement_type: { label: 'Measurement Type', kind: 'short' },
  data_processing: { label: 'Data Processing', kind: 'text' },
  population: { label: 'Population', kind: 'short' },
  units_number: { label: 'Units Number', kind: 'short' },
  task_number: { label: 'Task Number', kind: 'short' },
  sample_size: { label: 'Sample Size', kind: 'short' },
  sample_demographics: { label: 'Sample Demographics', kind: 'text' },
  country: { label: 'Country', kind: 'list' },
  educational_institution: { label: 'Educational Institution', kind: 'short' },
  data_standard: { label: 'Data Standard', kind: 'short' },
  learning_environment: { label: 'Learning Environment', kind: 'short' },
  aggregation: { label: 'Aggregation', kind: 'short' },
  aggregation_level: { label: 'Aggregation Level', kind: 'short' },
  related_publication_url: { label: 'Related Publication URL', kind: 'url' },
  related_publication: { label: 'Related Publication', kind: 'text' },
  research_question: { label: 'Research Question', kind: 'text' },
  future_work: { label: 'Future Work', kind: 'text' },
  fairness_score_text: { label: 'Fairness Score Text', kind: 'text' },
  fairness_score: { label: 'Fairness Score', kind: 'text' },
} as const;
type Field = keyof typeof DATASET_EDIT_SCHEMA;
export const DATASET_EDIT_FIELDS = Object.keys(DATASET_EDIT_SCHEMA) as Field[];
type Payload = Partial<Record<Field, unknown>>;
type Errors = Partial<Record<Field, string[]>>;
const contributorKeys = ['displayName', 'givenName', 'familyName', 'identifier', 'affiliation'];

function validArray(value: unknown, contributors: boolean): boolean {
  return (
    Array.isArray(value) &&
    value.every((entry) =>
      contributors
        ? entry !== null &&
          typeof entry === 'object' &&
          !Array.isArray(entry) &&
          Object.keys(entry).every((key) => contributorKeys.includes(key) && typeof entry[key] === 'string')
        : typeof entry === 'string',
    )
  );
}

// Never infer a delimiter, JSON schema, or a representation for missing
// contributors. Existing recognizable JSON arrays can be edited as JSON text;
// other list columns retain the literal text used by the shipped imports.
function representation(field: Field, current: unknown): 'text' | 'json' | 'locked' {
  const kind = DATASET_EDIT_SCHEMA[field].kind;
  // Imports establish prose fairness scores, but no JSON score schema.
  if (field === 'fairness_score' && typeof current === 'string' && /^\s*[\[{]/.test(current)) return 'locked';
  if (kind !== 'list' && kind !== 'contributors') return 'text';
  if (typeof current === 'string' && /^[\s]*[\[{]/.test(current)) {
    try {
      return validArray(JSON.parse(current), kind === 'contributors') ? 'json' : 'locked';
    } catch {
      return 'locked';
    }
  }
  return kind === 'contributors' || (current != null && typeof current !== 'string') ? 'locked' : 'text';
}

export function datasetEditFields(dataset: dataset_catalog) {
  return DATASET_EDIT_FIELDS.map((name) => {
    const definition = DATASET_EDIT_SCHEMA[name];
    const mode = representation(name, dataset[name]);
    return {
      name,
      label: definition.label,
      kind: definition.kind,
      required: 'required' in definition && definition.required,
      value: mode === 'locked' ? '' : (dataset[name] ?? ''),
      locked: mode === 'locked',
      multiline: ['text', 'list', 'contributors'].includes(definition.kind),
      maxLength:
        definition.kind === 'url' ? 1024 : definition.kind === 'short' || definition.kind === 'date' ? 255 : undefined,
      help:
        mode === 'locked'
          ? 'This field is preserved unchanged because its stored structure is not recognized.'
          : mode === 'json'
            ? definition.kind === 'contributors'
              ? 'JSON array of contributors. Supported text properties: displayName, givenName, familyName, identifier, affiliation.'
              : 'JSON array of text values. Keep brackets and quotes; commas inside values are allowed.'
            : definition.kind === 'list'
              ? 'Text values. Keep the existing separators; values are stored exactly as entered.'
              : definition.kind === 'date'
                ? 'Use YYYY, YYYY-MM, or YYYY-MM-DD. Leave unchanged legacy dates as they are.'
                : ['units_number', 'task_number', 'sample_size'].includes(name)
                  ? 'A count or descriptive text, such as “6 assignments”.'
                  : definition.kind === 'text'
                    ? 'Text, up to 65,535 UTF-8 bytes.'
                    : '',
    };
  });
}

export function parseDatasetEditPayload(body: unknown): { payload: Payload } | { error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.getPrototypeOf(body) !== Object.prototype)
    return { error: 'Submit a JSON object containing supported dataset metadata fields.' };
  if (Object.keys(body).some((key) => !DATASET_EDIT_FIELDS.includes(key as Field)))
    return {
      error: 'Only editable dataset metadata fields are accepted. Identity and catalog type cannot be changed.',
    };
  return { payload: body as Payload };
}

function validDate(value: string) {
  if (!/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(value) || Number(value.slice(0, 4)) < 1) return false;
  const full = value.length === 4 ? value + '-01-01' : value.length === 7 ? value + '-01' : value;
  const date = new Date(full + 'T00:00:00Z');
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === full;
}

export function validateDatasetEdit(payload: Payload, current: dataset_catalog) {
  // The actual values of list columns are strings, despite the entity types.
  // Passing only strings/null here avoids mysql2's implicit array/object coercion.
  const changes: Partial<Record<Field, string | number | null>> = {};
  const errors: Errors = {};
  for (const field of DATASET_EDIT_FIELDS) {
    const input = payload[field];
    if (!Object.hasOwn(payload, field) || input === current[field]) continue;
    const definition = DATASET_EDIT_SCHEMA[field];
    const mode = representation(field, current[field]);
    const fail = (message: string) => {
      errors[field] = [message];
    };
    if (mode === 'locked') {
      fail('This field cannot be edited safely because its stored structure is not recognized.');
      continue;
    }
    if (input === null) {
      if (field === 'title') fail('This field is required.');
      else changes[field] = null;
      continue;
    }
    if (definition.kind === 'year' || definition.kind === 'integer') {
      const number = typeof input === 'string' && /^\d+$/.test(input) ? Number(input) : input;
      const max = definition.kind === 'year' ? 9999 : 2147483647;
      const min = definition.kind === 'year' ? 1 : 0;
      if (input === '') {
        if (current[field] !== null) changes[field] = null;
      } else if (typeof number !== 'number' || !Number.isInteger(number) || number < min || number > max)
        fail(`Enter a whole number from ${min} to ${max}, or leave blank.`);
      else if (number !== current[field]) changes[field] = number;
      continue;
    }
    if (typeof input !== 'string') {
      fail('Enter a text value.');
      continue;
    }
    let value = input;
    if (field === 'title' && !value.trim()) fail('This field is required.');
    else if (mode === 'json') {
      try {
        const parsed = JSON.parse(value);
        if (!validArray(parsed, definition.kind === 'contributors')) throw new Error();
        // A formatting-only edit is a no-op, retaining the original JSON bytes.
        if (JSON.stringify(parsed) === JSON.stringify(JSON.parse(current[field] as unknown as string))) continue;
        value = JSON.stringify(parsed);
      } catch {
        fail(
          definition.kind === 'contributors'
            ? 'Enter a JSON array of contributors using only supported text properties.'
            : 'Enter a JSON array containing only text values.',
        );
      }
    } else if ((definition.kind === 'list' || field === 'fairness_score') && /^\s*[\[{]/.test(value)) {
      fail('Keep this field as literal text. Its existing storage does not establish a JSON structure.');
    } else if (definition.kind === 'date' && value && !validDate(value)) {
      fail('Enter a valid year, year-month, or date (YYYY, YYYY-MM, YYYY-MM-DD).');
    } else if (definition.kind === 'url') {
      value = value.trim();
      if (
        value &&
        (safeCatalogURL(value) === null ||
          !isURL(value, {
            protocols: ['http', 'https'],
            require_protocol: true,
            require_valid_protocol: true,
            require_tld: false,
            allow_protocol_relative_urls: false,
            disallow_auth: true,
          }))
      )
        fail('Enter an absolute HTTP or HTTPS URL without credentials.');
    }
    const textColumn = ['text', 'list', 'contributors'].includes(definition.kind);
    const limit = definition.kind === 'url' ? 1024 : 255;
    if (textColumn ? Buffer.byteLength(value, 'utf8') > 65535 : !maxLength(value, limit))
      fail(textColumn ? 'Use at most 65,535 UTF-8 bytes.' : `Use at most ${limit} characters.`);
    if (!errors[field] && value !== current[field]) changes[field] = value;
  }
  return { changes, errors };
}
