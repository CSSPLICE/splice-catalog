import React, { createContext, useEffect, useRef, useState } from 'react';
import { ApiClient } from 'adminjs';
import { nativeDeletionPresentation } from './nativeDeletionPresentation';
import { bundleRequest, bundleResourceId } from './bundleAdmin';

export const NativeDeletionContext = createContext(null);
/** Presentation only: native GET previews and POST actions retain all server authorization. */
export default function useNativeDeletion(resource, refresh, unavailable = false) {
  const [target, setTarget] = useState(null);
  const [state, setState] = useState({});
  const lock = useRef(false),
    sequence = useRef(0),
    trigger = useRef(null);
  const active = useRef(false),
    mounted = useRef(false);
  const bundles = resource.id === bundleResourceId;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      sequence.current++;
    };
  }, []);
  const open = async (records, bulk, source) => {
    if (lock.current || unavailable || active.current) return;
    const ids = records.map((record) => String(record.id));
    if (!ids.length || new Set(ids).size !== ids.length) return;
    if (
      !records.every((record) =>
        (bulk ? record.bulkActions : record.recordActions)?.some((a) => a.name === (bulk ? 'bulkDelete' : 'delete')),
      )
    )
      return;
    const snapshot = { ids, bulk, records: structuredClone(records) };
    active.current = true;
    const revision = ++sequence.current;
    trigger.current = source;
    setTarget(snapshot);
    setState({ loading: true });
    try {
      if (bundles) {
        const preview = await bundleRequest('/deletion/preview', { ids });
        if (revision !== sequence.current) return;
        if (
          !preview.confirmationToken ||
          preview.records.length !== ids.length ||
          !ids.every((id) => preview.records.some((record) => String(record.id) === id))
        )
          throw new Error('Selection changed');
        setTarget({ ...snapshot, ...preview, records: preview.records.map((params) => ({ id: params.id, params })) });
        setState({});
        return;
      }
      const api = new ApiClient();
      const response = bulk
        ? await api.bulkAction({
            resourceId: resource.id,
            actionName: 'bulkDelete',
            recordIds: ids,
            method: 'get',
            timeout: 30000,
          })
        : await api.recordAction({
            resourceId: resource.id,
            actionName: 'delete',
            recordId: ids[0],
            method: 'get',
            timeout: 30000,
          });
      if (revision !== sequence.current) return;
      const preview = bulk ? response.data.records : [response.data.record];
      if (
        response.data.notice?.type === 'error' ||
        !Array.isArray(preview) ||
        preview.length !== ids.length ||
        !ids.every((id) => preview.some((r) => String(r?.id) === id))
      )
        throw new Error('Selection changed');
      if (
        !preview.every((r) =>
          (bulk ? r.bulkActions : r.recordActions)?.some((a) => a.name === (bulk ? 'bulkDelete' : 'delete')),
        )
      )
        throw new Error('Access changed');
      setTarget({ ...snapshot, records: ids.map((id) => preview.find((r) => String(r.id) === id)) });
      setState({});
    } catch (error) {
      if (revision === sequence.current)
        setState({
          error:
            bundles && error.status
              ? error.message
              : 'The complete selection could not be verified. Cancel and refresh the list before trying again.',
        });
    }
  };
  const confirm = async () => {
    if (lock.current || !target || state.loading || state.error || state.result) return;
    lock.current = true;
    setState({ busy: true });
    const api = new ApiClient();
    let confirmed = false;
    const presentation = nativeDeletionPresentation(resource.id);
    const successMessage = `${target.ids.length} ${target.ids.length === 1 ? presentation?.singular || 'record' : presentation?.plural || 'records'} deleted.`;
    try {
      if (bundles) {
        const data = await bundleRequest('/deletion/execute', { confirmationToken: target.confirmationToken });
        if (
          data.deleted?.length !== target.ids.length ||
          !target.ids.every((id) => data.deleted.some((value) => String(value) === id))
        ) {
          throw new Error('Unconfirmed response');
        }
      } else {
        const response = target.bulk
          ? await api.bulkAction({
              resourceId: resource.id,
              actionName: 'bulkDelete',
              recordIds: [...target.ids],
              method: 'post',
              timeout: 30000,
            })
          : await api.recordAction({
              resourceId: resource.id,
              actionName: 'delete',
              recordId: target.ids[0],
              method: 'post',
              timeout: 30000,
            });
        if (!mounted.current) return;
        const data = response.data;
        const returned = target.bulk ? data.records : [data.record];
        if (
          data.notice?.type !== 'success' ||
          !data.redirectUrl ||
          !Array.isArray(returned) ||
          returned.length !== target.ids.length ||
          !target.ids.every((id) => returned.some((r) => String(r?.id) === id))
        )
          throw new Error('Unconfirmed response');
      }
      confirmed = true;
      setState({ result: { message: successMessage } });
      // Keep confirmation in place while refreshing, so a failed refresh cannot look like a failed deletion.
      const refreshed = await refresh?.();
      if (!mounted.current) return;
      if (refreshed === null) {
        setState({
          result: {
            message: `${successMessage} The list refresh failed. Close and refresh before choosing another action.`,
          },
        });
        return;
      }
      active.current = false;
      setTarget(null);
      trigger.current?.isConnected && trigger.current.focus({ preventScroll: true });
    } catch (error) {
      if (!mounted.current) return;
      if (confirmed) {
        setState({
          result: {
            message: `${successMessage} The list refresh failed. Close and refresh before choosing another action.`,
          },
        });
        return;
      }
      if (bundles) {
        setState({
          result: {
            error: true,
            message: error.status
              ? error.message
              : 'The deletion could not be confirmed. Close and refresh to check the current records before trying again.',
          },
        });
        return;
      }
      // Native bulk deletion is concurrent and not transactional. Never label an entire failed batch deleted.
      const checks = await Promise.all(
        target.ids.map(async (id) => {
          try {
            const { data } = await api.recordAction({
              resourceId: resource.id,
              actionName: 'delete',
              recordId: id,
              method: 'get',
              timeout: 30000,
            });
            // AdminJS encodes record absence/authorization errors in successful HTTP responses too.
            if (data.record?.baseError?.type === 'NotFoundError') return { id, outcome: 'absent' };
            const present = !data.record?.baseError && data.notice?.type !== 'error' && String(data.record?.id) === id;
            return { id, outcome: present ? 'present' : 'unknown' };
          } catch (error) {
            return { id, outcome: error.response?.status === 404 ? 'absent' : 'unknown' };
          }
        }),
      );
      const describe = (outcome) =>
        checks
          .filter((r) => r.outcome === outcome)
          .map((r) => r.id)
          .join(', ') || 'none';
      if (!mounted.current) return;
      setState({
        result: {
          error: true,
          message: `Deletion was not fully confirmed and will not be retried. Last check — absent IDs: ${describe('absent')}; still present IDs: ${describe('present')}; unverified IDs: ${describe('unknown')}. Some operations may still be completing. Close and refresh before choosing another action.`,
        },
      });
    } finally {
      lock.current = false;
    }
  };
  const cancel = async () => {
    if (lock.current) return;
    sequence.current++;
    if (state.result) {
      // A read failure must not cause an unhandled rejection or repeat a confirmed deletion.
      try {
        await refresh?.();
      } catch {
        /* The result remains authoritative; close only on explicit request. */
      }
    }
    if (!mounted.current) return;
    active.current = false;
    setTarget(null);
    setState({});
    if (trigger.current?.isConnected) trigger.current.focus({ preventScroll: true });
  };
  return { target, ...state, open, confirm, cancel, unavailable };
}
