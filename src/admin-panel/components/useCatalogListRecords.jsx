import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ApiClient } from 'adminjs';

/** Used only by SpliceResourceList. All filtering, ordering and persistence stay in the native list action. */
export default function useCatalogListRecords(resourceId, search) {
  const location = useLocation();
  const navigate = useNavigate();
  const current = useRef();
  const previous = current.current;
  // Preserve explicit same-query navigations as refreshes. Our canonical URL rewrite
  // alone must not launch a duplicate request or invalidate the in-flight read.
  const changed =
    !previous ||
    previous.resourceId !== resourceId ||
    previous.search !== search ||
    previous.locationState !== location.state ||
    (previous.locationKey !== location.key && !previous.normalizing);
  const revision = (previous?.revision || 0) + Number(changed);
  current.current = {
    resourceId,
    search,
    locationState: location.state,
    locationKey: location.key,
    normalizing: new URLSearchParams(location.search).toString() !== search,
    revision,
    navigate,
  };
  const sequence = useRef(0);
  const mounted = useRef(false);
  const [state, setState] = useState({
    records: [],
    loading: true,
    stale: false,
    page: 1,
    perPage: 25,
    total: 0,
    direction: 'asc',
    sortBy: undefined,
  });
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      sequence.current++;
    };
  }, []);
  const fetchData = useCallback(async () => {
    const scope = current.current;
    const request = ++sequence.current;
    const isCurrent = () =>
      mounted.current && request === sequence.current && current.current.revision === scope.revision;
    setState((previous) => ({ ...previous, loading: true, revision: scope.revision }));
    const query = new URLSearchParams(scope.search);
    try {
      const api = new ApiClient();
      // A concurrent deletion may shrink more than one page. Bound reconciliation reads.
      for (let attempt = 0; attempt < 3; attempt++) {
        const response = await api.resourceAction({
          resourceId: scope.resourceId,
          actionName: 'list',
          params: query,
          timeout: 30000,
          headers: { 'Cache-Control': 'no-cache' },
        });
        if (!isCurrent()) return null;
        const { records, meta, notice, redirectUrl } = response.data;
        if (
          !Array.isArray(records) ||
          !meta ||
          !Number.isSafeInteger(meta.total) ||
          meta.total < 0 ||
          !Number.isSafeInteger(meta.page) ||
          meta.page < 1 ||
          !Number.isSafeInteger(meta.perPage) ||
          meta.perPage < 1 ||
          notice?.type === 'error' ||
          redirectUrl
        )
          throw new Error('Invalid list response');
        const lastPage = Math.max(1, Math.ceil(meta.total / meta.perPage));
        if (meta.page > lastPage) {
          query.set('page', String(lastPage));
          continue;
        }
        setState({
          records,
          ...meta,
          loading: false,
          stale: false,
          revision: scope.revision,
        });
        if (query.toString() !== scope.search) scope.navigate({ search: query.toString() }, { replace: true });
        return response;
      }
      throw new Error('List changed during refresh');
    } catch {
      if (isCurrent()) setState((previous) => ({ ...previous, stale: true }));
      return null;
    } finally {
      if (isCurrent()) setState((previous) => ({ ...previous, loading: false }));
    }
  }, []);
  useEffect(() => {
    void fetchData();
    return () => {
      sequence.current++;
    };
  }, [revision, fetchData]);
  return { ...state, loading: state.loading || state.revision !== revision, fetchData };
}
