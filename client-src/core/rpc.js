    // --------------------------------------------------------------- RPC

    async function call(method, payload, signal) {
      const response = await fetch(RPC_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method, payload: payload ?? {} }),
        credentials: 'same-origin',
        ...(signal ? { signal } : {}),
      })
      let result
      try {
        result = await response.json()
      } catch {
        throw new Error(`HTTP ${response.status}`)
      }
      if (!result.ok) {
        const err = new Error(result.error.message)
        err.code = result.error.code
        throw err
      }
      if (['runQuery', 'searchLogs', 'deleteHistory', 'clearHistory'].includes(method)) {
        for (const listener of resultListeners) listener(['runQuery', 'searchLogs'].includes(method) ? payload.sessionId : undefined)
      }
      return result.value
    }
