// Which plugins and versions exist: read from the published catalogs (env.CATALOG_URL, e.g. https://open-mpc.github.io/catalog.json),
// cached by Cloudflare for an hour. Reports and likes for anything else are refused, so nobody can fill the tables with made-up ids.
// Returns Map<plugin id, Set<version>>, or null if the catalog cannot be read (writes then fail closed).
async function readFeed(url) {
  try {
    const r = await fetch(url, { cf: { cacheTtl: 3600, cacheEverything: true } })
    if (!r.ok) return []
    const data = await r.json()
    return (data.plugins ?? []).filter(p => p && typeof p.id === 'string')
  } catch { return [] }
}
// catalog.json, plus the free closed-source plugins in catalog-closed.json beside it (mpc-vst-plugins docs/CLOSED_SOURCE.md). Without
// the second file the open plugins work as before. Without catalog.json the answer is null, so writes fail closed.
export async function readCatalog(env) {
  const [open, closed] = await Promise.all([readFeed(env.CATALOG_URL), readFeed(env.CATALOG_URL.replace(/catalog\.json$/, 'catalog-closed.json'))])
  if (!open.length) return null
  const ids = new Set(open.map(p => p.id))
  return open.concat(closed.filter(p => !ids.has(p.id)))
}
export async function knownPlugins(env) {
  const plugins = await readCatalog(env)
  if (!plugins) return null
  return new Map(plugins.map(p => [p.id, new Set((p.versions ?? []).map(v => v.version).filter(Boolean))]))
}
