import React from 'react';
import { flat } from 'adminjs';
import ContentUrl from './ContentUrl';
import CopyableValue from './CopyableValue';
import { httpURL } from './CatalogRecordNavigation';
import { constraintFindings } from './validationConstraints';
import { findingMessageParts, storedFindingPresentation } from './storedFindingPresentation';

function StoredFinding({ finding, record, findings }) {
  const proposed = storedFindingPresentation(finding, record, findings);
  // A recognized message format still needs the shared URL safety check before it becomes a link.
  const presentation = proposed.url && !httpURL(proposed.url) ? { heading: proposed.heading } : proposed;
  const identifier = presentation.persistentID ?? presentation.url;
  const identifierLabel = presentation.persistentID !== undefined ? 'Persistent ID' : 'URL';
  const repeatsRecordIdentifier =
    presentation.persistentID !== undefined && presentation.persistentID === record.params.persistentID;
  const parts = findingMessageParts(finding.message).map((part) => ({
    ...part,
    url: part.candidateURL && httpURL(part.text) ? part.text : null,
  }));
  const linkedMessage = parts.some((part) => part.url);
  const original = (
    <span className="splice-admin-finding-message">
      {finding.messageMissing ? 'Message not recorded' : finding.message}
    </span>
  );
  return (
    <li>
      <header className="splice-admin-stored-finding-heading">
        <span className={`splice-admin-finding-severity splice-admin-finding-${finding.tone}`}>
          {finding.severityMissing ? 'Severity not recorded' : finding.severity}
        </span>
        <h3>{presentation.heading}</h3>
      </header>
      {presentation.summary ? (
        <>
          <p className="splice-admin-stored-finding-summary">{presentation.summary}</p>
          {!repeatsRecordIdentifier && (
            <div className="splice-admin-stored-finding-identifier">
              <span>{identifierLabel}</span>
              {httpURL(identifier) ? (
                <ContentUrl value={identifier} label={identifierLabel} />
              ) : (
                <CopyableValue value={identifier} label={identifierLabel} />
              )}
            </div>
          )}
        </>
      ) : linkedMessage && !finding.messageMissing ? (
        <div className="splice-admin-stored-finding-description">
          {parts.map((part, index) =>
            part.url ? (
              <ContentUrl key={index} value={part.url} label="Stored finding URL" />
            ) : (
              <span key={index}>{part.text}</span>
            ),
          )}
        </div>
      ) : (
        original
      )}
      {(presentation.summary || linkedMessage) && (
        <details className="splice-admin-stored-finding-original">
          <summary>Original stored message</summary>
          {original}
        </details>
      )}
      <div className="splice-admin-stored-finding-rule">
        <span>Validation rule</span>
        <code>{finding.key || 'Not recorded'}</code>
      </div>
    </li>
  );
}

/** Show-only presentation: list previews and their disclosure behavior remain untouched. */
export default function StoredFindings({ record }) {
  const findings = constraintFindings(flat.get(record.params, 'constraints'));
  return (
    <div className="splice-admin-stored-findings" data-property="constraints" data-testid="property-show-constraints">
      <p className="splice-admin-stored-findings-count">
        {findings.length} stored {findings.length === 1 ? 'finding' : 'findings'}
      </p>
      {findings.length ? (
        <ul className="splice-admin-constraint-findings">
          {findings.map((finding, index) => (
            <StoredFinding key={index} finding={finding} record={record} findings={findings} />
          ))}
        </ul>
      ) : (
        <p className="splice-admin-constraint-empty">No findings recorded</p>
      )}
    </div>
  );
}
