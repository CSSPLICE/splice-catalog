import { isEmail, isURL, maxLength } from 'class-validator';
import type { slc_tools_catalog } from '../db/entities/SLCToolsCatalog.js';
import { safeCatalogURL } from '../utils/catalogRendering.js';

// All six persisted columns are VARCHAR(255), including description and
// interface. Interface is legacy plain text, not a JSON/tag-list column.
export const TOOL_EDIT_FIELDS = [
  'platform_name',
  'url',
  'description',
  'license',
  'interface',
  'contact_email',
] as const;
type Field = (typeof TOOL_EDIT_FIELDS)[number];
type Payload = Partial<Record<Field, unknown>>;
export type ToolEditErrors = Partial<Record<Field | '_form', string[]>>;
export type ToolEditChanges = Partial<Pick<slc_tools_catalog, Field>>;

export function toolEditMetadata(tool: slc_tools_catalog) {
  return Object.fromEntries(TOOL_EDIT_FIELDS.map((field) => [field, tool[field]]));
}

export function publicToolMetadata(tool: slc_tools_catalog) {
  return { id: tool.id, catalog_type: tool.catalog_type, ...toolEditMetadata(tool) };
}

export function parseToolEditPayload(body: unknown): { payload: Payload } | { error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.getPrototypeOf(body) !== Object.prototype) {
    return { error: 'Submit a JSON object containing supported tool metadata fields.' };
  }
  if (Object.keys(body).some((key) => !TOOL_EDIT_FIELDS.includes(key as Field))) {
    return {
      error:
        'Only editable tool metadata fields are accepted. Identity, catalog type and credentials cannot be changed.',
    };
  }
  return { payload: body as Payload };
}

function httpURL(value: string) {
  return (
    safeCatalogURL(value) !== null &&
    isURL(value, {
      protocols: ['http', 'https'],
      require_protocol: true,
      require_valid_protocol: true,
      require_tld: false,
      allow_protocol_relative_urls: false,
      disallow_auth: true,
    })
  );
}

// Validate only explicitly changed fields. Untouched nulls, spacing and other
// incomplete legacy values must survive corrections to unrelated metadata.
export function validateToolEdit(payload: Payload, current: slc_tools_catalog) {
  const changes: ToolEditChanges = {};
  const errors: ToolEditErrors = {};
  for (const field of TOOL_EDIT_FIELDS) {
    if (!Object.hasOwn(payload, field) || payload[field] === current[field]) continue;
    const required = field === 'platform_name' || field === 'url';
    const value = payload[field] === null && !required ? '' : payload[field];
    if (typeof value !== 'string') {
      errors[field] = ['Enter a text value.'];
      continue;
    }
    const normalized = value.trim();
    if (required && !normalized) errors[field] = ['This field is required.'];
    else if (!maxLength(normalized, 255)) errors[field] = ['Use at most 255 characters.'];
    else if (field === 'url' && !httpURL(normalized))
      errors[field] = ['Enter an absolute HTTP or HTTPS URL without credentials.'];
    else if (field === 'license' && /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(normalized) && !httpURL(normalized)) {
      errors[field] = ['Use a license name or an absolute HTTP or HTTPS URL without credentials.'];
    } else if (field === 'contact_email' && normalized && !isEmail(normalized))
      errors[field] = ['Enter a valid email address.'];
    else if (normalized !== current[field]) Object.assign(changes, { [field]: normalized });
  }
  return { changes, errors };
}
