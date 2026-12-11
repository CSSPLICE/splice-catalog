import React, { useLayoutEffect, useRef, useState } from 'react';
import { flat } from 'adminjs';
import { ValueGroup } from '@adminjs/design-system';
import { constraintFindings } from './validationConstraints';

function Finding({ finding, preview }) {
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  const message = useRef(null);
  useLayoutEffect(() => {
    if (!preview || expanded) return undefined;
    const node = message.current;
    const measure = () => setClipped(node.scrollHeight > node.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [preview, expanded, finding.message]);
  return (
    <li>
      <span className={`splice-admin-finding-severity splice-admin-finding-${finding.tone}`}>
        {finding.severityMissing ? 'Severity not recorded' : finding.severity}
      </span>
      <div className="splice-admin-finding-text">
        <span
          ref={message}
          className={`splice-admin-finding-message${preview && !expanded ? ' splice-admin-finding-preview' : ''}`}
        >
          {finding.messageMissing ? 'Message not recorded' : finding.message}
        </span>
        {preview && (clipped || expanded) && (
          <button
            type="button"
            className="splice-admin-finding-expand"
            aria-expanded={expanded}
            onClick={(event) => {
              event.stopPropagation();
              setExpanded(!expanded);
            }}
          >
            {expanded ? 'Show preview' : 'Read full message'}
          </button>
        )}
      </div>
      {finding.key && <small title={finding.key}>{finding.key}</small>}
    </li>
  );
}

/** Dynamic JSON keys are absent from the native mixed-property schema; read actual stored params. */
export default function ValidationFindings({ record, where, embedded = false }) {
  const findings = constraintFindings(flat.get(record.params, 'constraints'));
  const content = findings.length ? (
    <ul className="splice-admin-constraint-findings">
      {findings.map((finding, index) => (
        <Finding key={index} finding={finding} preview={where !== 'show'} />
      ))}
    </ul>
  ) : (
    <span className="splice-admin-constraint-empty">No findings recorded</span>
  );
  return where === 'show' && !embedded ? (
    <ValueGroup label="Findings">
      <div className="splice-admin-findings-details">{content}</div>
    </ValueGroup>
  ) : (
    content
  );
}
