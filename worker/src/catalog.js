// Which plugins and versions exist: read from the published catalogs (env.CATALOG_URL, e.g. https://open-mpc.github.io/catalog.json),
// cached by Cloudflare for an hour. Reports and likes for anything else are refused, so nobody can fill the tables with made-up ids.
// Returns Map<plugin id, Set<version>>, or null if the catalog cannot be read (writes then fail closed).
async function readFeed(url, key = 'plugins') {
  try {
    const r = await fetch(url, { cf: { cacheTtl: 3600, cacheEverything: true } })
    if (!r.ok) return []
    const data = await r.json()
    return (data[key] ?? []).filter(p => p && typeof p.id === 'string')
  } catch { return [] }
}
const beside = (env, file) => env.CATALOG_URL.replace(/catalog\.json$/, file)
// catalog.json, plus the free closed-source plugins in catalog-closed.json beside it (mpc-vst-plugins docs/CLOSED_SOURCE.md). Without
// the second file the open plugins work as before. Without catalog.json the answer is null, so writes fail closed.
export async function readCatalog(env) {
  const [open, closed] = await Promise.all([readFeed(env.CATALOG_URL), readFeed(beside(env, 'catalog-closed.json'))])
  if (!open.length) return null
  const ids = new Set(open.map(p => p.id))
  return open.concat(closed.filter(p => !ids.has(p.id)))
}
// What can be liked and reported besides plugins: apps, companion apps and controller scripts, each with one current `version`, and
// the add-ins in Akai's Devices folder (scripts with a helper), which list their `versions` as plugins do.
const OTHERS = [['device_apps.json', 'systems'], ['apps.json', 'apps'], ['controllers.json', 'controllers'],
  ['catalog-devices.json', 'plugins']]
const versionsOf = x => new Set([x.version, ...(x.versions ?? []).map(v => v.version)].filter(Boolean).map(String))
// Map<id, Set<version>> of the plugins; with `others`, of the apps and controller scripts too (a plugin keeps an id both use).
export async function knownPlugins(env, others = false) {
  const plugins = await readCatalog(env)
  if (!plugins) return null
  const known = new Map(plugins.map(p => [p.id, new Set((p.versions ?? []).map(v => v.version).filter(Boolean))]))
  if (others) {
    for (const list of await Promise.all(OTHERS.map(([file, key]) => readFeed(beside(env, file), key))))
      for (const x of list) if (!known.has(x.id)) known.set(x.id, versionsOf(x))
  }
  return known
}
