import { createContext, useEffect, useRef, useState } from 'react';
import { deleteCatalogRecord, deletionTarget } from './catalogDeletion';

export const CatalogDeletionContext = createContext(null);

export default function useCatalogDeletion(resource, refresh, blocked, contextKey) {
  const [target, setTarget] = useState(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState(null);
  const inFlight = useRef(false);
  const pending = useRef(null);
  const opener = useRef(null);
  const restoreRequested = useRef(false);
  const uncertainIds = useRef(new Set());
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!inFlight.current) {
      pending.current = null;
      setTarget(null);
    }
  }, [contextKey]);
  useEffect(() => {
    if (target || busy || !restoreRequested.current || !mounted.current) return;
    // Wait for the refreshed rows and dialog removal to commit before checking the opener.
    restoreRequested.current = false;
    const fallback = document.querySelector('.splice-admin-list-table');
    (opener.current?.isConnected ? opener.current : fallback)?.focus({ preventScroll: true });
  }, [target, busy]);
  const cancel = () => {
    if (inFlight.current) return;
    pending.current = null;
    restoreRequested.current = true;
    setTarget(null);
  };
  return {
    target,
    busy,
    feedback,
    cancel,
    canDelete: (id) => !blocked && !busy && !uncertainIds.current.has(id),
    open: (record, element) => {
      const next = deletionTarget(resource, record);
      if (blocked || inFlight.current || pending.current || !next || uncertainIds.current.has(next.id)) return;
      opener.current = element;
      pending.current = next;
      setTarget(next);
    },
    confirm: async () => {
      const captured = pending.current;
      if (!captured || inFlight.current || blocked) return;
      inFlight.current = true;
      setBusy(true);
      try {
        const result = await deleteCatalogRecord(captured);
        if (!mounted.current) return;
        if (result.kind === 'uncertain') uncertainIds.current.add(captured.id);
        setFeedback({ ...result, id: captured.id });
        await refresh();
      } finally {
        inFlight.current = false;
        if (mounted.current) {
          pending.current = null;
          restoreRequested.current = true;
          setTarget(null);
          setBusy(false);
        }
      }
    },
  };
}
