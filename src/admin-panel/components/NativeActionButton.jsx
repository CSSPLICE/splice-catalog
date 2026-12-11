import React, { useContext } from 'react';
import { OriginalActionButton } from 'adminjs';
import { useLocation } from 'react-router-dom';
import { nativeDeletionPresentation } from './nativeDeletionPresentation';
import { NativeDeletionContext } from './useNativeDeletion';

export default function NativeActionButton(props) {
  const deletion = useContext(NativeDeletionContext);
  const location = useLocation();
  if (!nativeDeletionPresentation(props.resourceId)) return <OriginalActionButton {...props} />;
  if (props.action?.name === 'delete' && deletion) {
    const child = React.Children.toArray(props.children)[0];
    return React.cloneElement(child, {
      href: undefined,
      role: 'button',
      tabIndex: 0,
      'aria-disabled': deletion.unavailable || !!deletion.target,
      'data-testid': 'action-delete',
      onClick: (event) => {
        event.preventDefault();
        event.stopPropagation();
        deletion.open(
          [{ id: props.recordId, params: { id: props.recordId }, recordActions: [props.action] }],
          false,
          event.currentTarget.closest('details')?.querySelector('summary') || event.currentTarget,
        );
      },
      onKeyDown: (event) => {
        if (['Enter', ' '].includes(event.key)) {
          event.preventDefault();
          event.currentTarget.click();
        }
      },
    });
  }
  return <OriginalActionButton {...props} search={props.search ?? location.search} />;
}
