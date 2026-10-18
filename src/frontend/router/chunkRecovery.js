const RELOAD_GUARD_PREFIX = 'cfsm:route-chunk-reload:'
const RELOAD_GUARD_MS = 60_000

export function recoverRouteChunkError(error, to, router, browser = window) {
  const message = String(error?.message || error || '')
  if (!/Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Loading chunk \S+ failed|Unable to preload CSS/i.test(message)) return false
  if (!to?.fullPath) return false

  const now = Date.now()
  const key = RELOAD_GUARD_PREFIX + to.fullPath
  try {
    const previous = Number(browser.sessionStorage.getItem(key)) || 0
    if (previous && now - previous < RELOAD_GUARD_MS) return false
    browser.sessionStorage.setItem(key, String(now))
  } catch (_) {
    // Without a persistent guard a failed initial route could reload forever.
    return false
  }

  browser.location.assign(router.resolve(to).href)
  browser.location.reload()
  return true
}
