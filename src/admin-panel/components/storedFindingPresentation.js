/** Describe only known rules and explicit stored statements; never infer a save from a duplicate key. */
const headings = {
  isNotEmpty: 'Required value',
  isString: 'Text value expected',
  isArray: 'List value expected',
  isUrl: 'URL format',
  reachable: 'URL reachability',
  duplicate: 'Duplicate record',
};
export function storedFindingPresentation(finding, record, findings = [finding]) {
  const update =
    finding.key === 'duplicate' && finding.severity === 'notice' && !finding.messageMissing
      ? /^existing record with persistentID "([\s\S]*)" was updated$/.exec(finding.message)
      : null;
  if (update && record.params.property === 'persistentID') {
    if (update[1] !== record.params.persistentID)
      return {
        heading: 'Duplicate record',
        summary: 'The stored finding references an existing record with a different Persistent ID.',
        persistentID: update[1],
      };
    if (findings.some((item) => item.severity === 'error'))
      return {
        heading: 'Duplicate record',
        summary: 'The stored finding identifies an existing record with the same Persistent ID.',
        persistentID: update[1],
      };
    return {
      heading: 'Existing record updated',
      summary: 'A record with the same Persistent ID already existed and was updated.',
      persistentID: update[1],
    };
  }
  const unreachable =
    finding.key === 'reachable' && !finding.messageMissing
      ? /^url (https?:\/\/\S+) for field \S+ could not be reached$/.exec(finding.message)
      : null;
  if (unreachable)
    return {
      heading: 'URL reachability',
      summary: 'The stored URL could not be reached.',
      url: unreachable[1],
    };
  return { heading: Object.hasOwn(headings, finding.key) ? headings[finding.key] : 'Validation finding' };
}

/** Leave ambiguous trailing punctuation alone rather than guessing which bytes belong to a URL. */
export function findingMessageParts(message) {
  const parts = [];
  const pattern = /\bhttps?:\/\/[^\s<>"']+/gi;
  let start = 0;
  for (const match of message.matchAll(pattern)) {
    const value = match[0],
      offset = match.index;
    const quote = message[offset - 1];
    const quoted = ['"', "'"].includes(quote) && message[offset + value.length] === quote;
    if (!quoted && /[.,;:!?)\]}]$/.test(value)) continue;
    if (offset > start) parts.push({ text: message.slice(start, offset) });
    parts.push({ text: value, candidateURL: true });
    start = offset + value.length;
  }
  if (start < message.length) parts.push({ text: message.slice(start) });
  return parts;
}
