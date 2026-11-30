import { arrayMaxSize, isArray, isNotEmpty, isString, isURL, maxLength } from 'class-validator';
import type { slc_item_catalog } from '../db/entities/SLCItemCatalog.js';

export const SLC_ITEM_EDIT_FIELDS = [
  'title',
  'platform_name',
  'description',
  'iframe_url',
  'license',
  'author',
  'institution',
  'keywords',
  'features',
  'natural_language',
  'programming_language',
  'protocol',
  'protocol_url',
] as const;

type EditField = (typeof SLC_ITEM_EDIT_FIELDS)[number];
type EditPayload = Partial<Record<EditField, unknown>>;
export type SLCItemEditDTO = Partial<Pick<slc_item_catalog, EditField>>;
export type SLCItemEditErrors = Partial<Record<EditField | '_form', string[]>>;

const listFields = new Set<EditField>([
  'author',
  'institution',
  'keywords',
  'features',
  'natural_language',
  'programming_language',
  'protocol',
  'protocol_url',
]);
const optionalLists = new Set<EditField>(['programming_language', 'protocol', 'protocol_url']);
const optionalStrings = new Set<EditField>(['description', 'license']);

// JSON objects only, with no identity, relation, dotted-path, or prototype assignments.
// An empty object intentionally retries indexing without resubmitting old metadata.
export function parseSLCItemEditPayload(body: unknown): { payload: EditPayload } | { error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.getPrototypeOf(body) !== Object.prototype) {
    return { error: 'Submit a JSON object containing supported metadata fields.' };
  }
  if (Object.keys(body).some((key) => !SLC_ITEM_EDIT_FIELDS.includes(key as EditField))) {
    return { error: 'Only editable metadata fields are accepted. Identifiers and related records cannot be changed.' };
  }
  return { payload: body as EditPayload };
}

function sameValue(left: unknown, right: unknown): boolean {
  return (
    left === right ||
    (Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => value === right[index]))
  );
}

function isHttpURL(value: string): boolean {
  return isURL(value, {
    protocols: ['http', 'https'],
    require_protocol: true,
    require_valid_protocol: true,
    require_tld: false,
    allow_protocol_relative_urls: false,
    disallow_auth: true,
  });
}

/** Validate changes only: unchanged incomplete legacy metadata must not block a correction.
 * Required when changed: title/platform/iframe URL and the five non-optional lists.
 * Description follows the entity's warning-only policy; optional strings clear to ''
 * and optional lists to []. No entity validators, URL requests, or duplicate checks run.
 */
export function validateSLCItemEdit(
  payload: EditPayload,
  current: slc_item_catalog,
): {
  changes: SLCItemEditDTO;
  errors: SLCItemEditErrors;
} {
  const changes: SLCItemEditDTO = {};
  const errors: SLCItemEditErrors = {};
  for (const field of SLC_ITEM_EDIT_FIELDS) {
    if (!Object.hasOwn(payload, field) || sameValue(payload[field], current[field])) continue;
    let value = payload[field];
    if (listFields.has(field)) {
      if (value === null && optionalLists.has(field)) value = [];
      if (!isArray(value)) {
        errors[field] = ['Enter a list of text values.'];
        continue;
      }
      const values = value as unknown[];
      if (!arrayMaxSize(values, 100) || (!optionalLists.has(field) && values.length === 0)) {
        errors[field] = [optionalLists.has(field) ? 'Use at most 100 values.' : 'Use between 1 and 100 values.'];
        continue;
      }
      if (values.some((entry) => !isString(entry))) {
        errors[field] = ['Each list value must be text.'];
        continue;
      }
      const normalized = (values as string[]).map((entry) => entry.trim());
      if (normalized.some((entry) => !isNotEmpty(entry) || !maxLength(entry, 255) || entry.includes(','))) {
        errors[field] = ['Each value must contain 1–255 characters and no commas.'];
      } else if (Buffer.byteLength(normalized.join(','), 'utf8') > 65535) {
        errors[field] = ['The combined list is too long to store.'];
      } else if (field === 'protocol_url' && normalized.some((entry) => !isHttpURL(entry))) {
        errors[field] = ['Each protocol URL must be an absolute HTTP or HTTPS URL without credentials.'];
      } else if (!sameValue(normalized, current[field])) {
        Object.assign(changes, { [field]: normalized });
      }
    } else {
      if (value === null && optionalStrings.has(field)) value = '';
      if (!isString(value)) {
        errors[field] = ['Enter a text value.'];
        continue;
      }
      const normalized = (value as string).trim();
      const limit = field === 'description' ? 16383 : 255;
      if (!optionalStrings.has(field) && !isNotEmpty(normalized)) {
        errors[field] = ['This field is required.'];
      } else if (!maxLength(normalized, limit) || Buffer.byteLength(normalized, 'utf8') > 65535) {
        errors[field] = [`Use at most ${limit} characters.`];
      } else if (field === 'iframe_url' && !isHttpURL(normalized)) {
        errors[field] = ['Enter an absolute HTTP or HTTPS URL without credentials.'];
      } else if (field === 'license' && /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(normalized) && !isHttpURL(normalized)) {
        errors[field] = ['Use a license name or an absolute HTTP or HTTPS URL without credentials.'];
      } else if (normalized !== current[field]) {
        Object.assign(changes, { [field]: normalized });
      }
    }
  }
  return { changes, errors };
}
