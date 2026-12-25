import { useCallback, useEffect, useRef, useState } from 'react'

export function useResource<T>(loader: (fresh?: boolean) => Promise<T>, dependencies: unknown[] = []) {
  const [data, setData] = useState<T>()
  const [error, setError] = useState<Error>()
  const [loading, setLoading] = useState(true)
  const seqRef = useRef(0)
  const mountedRef = useRef(true)
  const loaderRef = useRef(loader)
  loaderRef.current = loader

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const load = useCallback(async (fresh: boolean) => {
    const seq = ++seqRef.current
    setLoading(true)
    setError(undefined)
    try {
      const value = await loaderRef.current(fresh)
      if (mountedRef.current && seq === seqRef.current) {
        setData(value)
      }
      return value
    } catch (reason) {
      if (mountedRef.current && seq === seqRef.current) {
        setError(reason instanceof Error ? reason : new Error(String(reason)))
      }
      return undefined
    } finally {
      if (mountedRef.current && seq === seqRef.current) {
        setLoading(false)
      }
    }
  }, dependencies)

  const refresh = useCallback(() => load(true), [load])
  useEffect(() => { void load(false) }, [load])
  return { data, error, loading, refresh }
}
