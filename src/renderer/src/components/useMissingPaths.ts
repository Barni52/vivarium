import React from 'react'

/**
 * Which of these host folders do not exist, checked a moment after they last
 * changed: a base folder is typed a character at a time, and every prefix of it
 * would otherwise be reported missing on the way.
 */
export function useMissingPaths(paths: string[]): Set<string> {
  const [missing, setMissing] = React.useState<string[]>([])
  const key = paths.join('\n')
  React.useEffect(() => {
    let alive = true
    const t = setTimeout(() => {
      void window.vivarium.missingPaths(key.split('\n').filter(Boolean)).then((m) => alive && setMissing(m))
    }, 250)
    return () => {
      alive = false
      clearTimeout(t)
    }
  }, [key])
  return new Set(missing)
}
