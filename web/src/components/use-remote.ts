import { describeApiError } from '@web/lib/api-client'
import { useCallback, useEffect, useRef, useState } from 'react'

/**
 * Read-only GitHub discovery fetch. Runs once `enabled`; only the latest request may set state.
 * `fetcher` must be referentially stable.
 */
export function useRemote<T>(fetcher: () => Promise<T>, enabled: boolean) {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const sequence = useRef(0)

  const reload = useCallback(() => {
    sequence.current += 1
    const ticket = sequence.current
    setLoading(true)
    setError(null)
    void fetcher().then(
      (next) => {
        if (ticket !== sequence.current) return
        setData(next)
        setLoading(false)
      },
      (caught: unknown) => {
        if (ticket !== sequence.current) return
        setError(describeApiError(caught))
        setLoading(false)
      }
    )
  }, [fetcher])

  useEffect(() => {
    if (enabled) reload()
    return () => {
      sequence.current += 1
      // The invalidated request will never settle `loading` itself.
      setLoading(false)
    }
  }, [enabled, reload])

  return { data, error, loading, reload }
}
