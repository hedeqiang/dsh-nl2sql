    // -------------------------------------------------------- tiny store

    function createStore(initial) {
      let state = initial
      const listeners = new Set()
      return {
        get: () => state,
        set(patch) {
          state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) }
          for (const l of [...listeners]) l()
        },
        subscribe(l) { listeners.add(l); return () => listeners.delete(l) },
      }
    }
    const store = createStore({ datasources: [], loaded: false, error: null, schemas: {}, version: 0 })
    function useStore(selector) {
      const get = () => selector(store.get())
      return useSyncExternalStore(store.subscribe, get, get)
    }
    async function refreshDatasources() {
      try {
        const datasources = await call('listDatasources', {}, AbortSignal.timeout(15000))
        store.set({ datasources, loaded: true, error: null })
      } catch (error) {
        store.set({ loaded: true, error: error.message })
      }
    }
    const sessionInfoCache = createStore({})
    const infoRequests = new Map()
    function loadSessionInfo(sessionId) {
      if (!sessionId || infoRequests.has(sessionId)) return infoRequests.get(sessionId)
      const previous = sessionInfoCache.get()[sessionId]
      const request = call('sessionInfo', { sessionId }, AbortSignal.timeout(10000)).then(info => {
        if (sessionInfoCache.get()[sessionId] === previous) sessionInfoCache.set({ [sessionId]: info })
      }).catch(() => {}).finally(() => infoRequests.delete(sessionId))
      infoRequests.set(sessionId, request)
      return request
    }
