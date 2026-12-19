import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { Miniflare } from 'miniflare'
import { applyMigrations, buildWorker } from './helpers.js'

let mf, db
before(async () => {
  mf = new Miniflare({ modules: true, cache: false, scriptPath: await buildWorker('.build/counts.js'), compatibilityDate: '2026-08-01', compatibilityFlags: ['nodejs_compat'], d1Databases: ['DB'] })
  db = await mf.getD1Database('DB')
  await applyMigrations(db)
})
after(async () => { await mf?.dispose() })

const user = (id, hidden = 0) => db.prepare('INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt, hidden) VALUES (?, ?, ?, 1, ?, ?, ?)').bind(id, id, id + '@example.test', '2026-11-05', '2026-11-05', hidden).run()
const report = (id, user_id, plugin, version, hidden = 0) => db.prepare('INSERT INTO working_reports (id, user_id, plugin_id, version, device, os, hidden) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, user_id, plugin, version, 'MPC Live II', '3.9.1', hidden).run()
const get = async () => { const r = await mf.dispatchFetch('http://x/api/counts'); return { r, body: await r.json() } }

test('empty database gives an empty object, cached and public', async () => {
  const { r, body } = await get()
  assert.equal(r.status, 200)
  assert.deepEqual(body, { counts: {} })
  assert.equal(r.headers.get('access-control-allow-origin'), '*')
  assert.match(r.headers.get('cache-control'), /max-age=300/)
})

test('counts distinct people across versions, and per version', async () => {
  await user('u1'); await user('u2'); await user('u3')
  await report('r1', 'u1', 'acid-303', '1.0.0')
  await report('r2', 'u1', 'acid-303', '1.1.0') // same person, new version: still one person overall
  await report('r3', 'u2', 'acid-303', '1.1.0')
  await db.prepare('INSERT INTO likes (plugin_id, user_id) VALUES (?, ?)').bind('acid-303', 'u1').run()
  await db.prepare('INSERT INTO likes (plugin_id, user_id) VALUES (?, ?)').bind('acid-303', 'u3').run()
  const { body } = await get()
  assert.deepEqual(body.counts['acid-303'], { working: 2, likes: 2, versions: { '1.0.0': 1, '1.1.0': 2 }, recent: 2, recent_likes: 2 }) // both reported and liked just now
})

test('hidden reports and hidden users never count', async () => {
  await user('bad', 1)
  await report('r4', 'bad', 'acid-303', '1.1.0')
  await db.prepare('INSERT INTO likes (plugin_id, user_id) VALUES (?, ?)').bind('acid-303', 'bad').run()
  await user('u4'); await report('r5', 'u4', 'other', '2.0.0', 1) // hidden report
  const { body } = await get()
  assert.equal(body.counts['acid-303'].working, 2)
  assert.equal(body.counts['acid-303'].likes, 2)
  assert.equal(body.counts.other, undefined)
})

test('recent counts distinct people in the last 7 days only, and is absent when nobody did', async () => {
  await user('old1'); await user('old2'); await user('new1')
  const at = (id, u, plugin, created, version = '1.0.0') => db.prepare('INSERT INTO working_reports (id, user_id, plugin_id, version, device, os, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, u, plugin, version, 'Force', '3.9.1', created).run()
  await at('o1', 'old1', 'trend-me', '2020-01-01 00:00:00'); await at('o2', 'old2', 'trend-me', '2020-01-02 00:00:00')
  await at('n1', 'new1', 'trend-me', new Date(Date.now() - 2 * 86400e3).toISOString().slice(0, 19).replace('T', ' '))
  await at('n2', 'new1', 'trend-me', new Date(Date.now() - 1 * 86400e3).toISOString().slice(0, 19).replace('T', ' '), '1.1.0') // same person twice: once
  await at('o3', 'old1', 'stale', '2020-01-01 00:00:00')
  const { body } = await get()
  assert.equal(body.counts['trend-me'].working, 3); assert.equal(body.counts['trend-me'].recent, 1)
  assert.equal(body.counts.stale.working, 1); assert.ok(!('recent' in body.counts.stale))
  assert.equal(body.counts['acid-303'].recent, 2)
})

test('plugin detail: breakdown, recent reports, nothing that identifies anyone', async () => {
  const r = await mf.dispatchFetch('http://x/api/plugin?id=acid-303')
  const body = await r.json(), text = JSON.stringify(body)
  assert.equal(r.status, 200)
  assert.equal(r.headers.get('access-control-allow-origin'), '*'); assert.match(r.headers.get('cache-control'), /max-age=300/)
  assert.equal(body.working, 2); assert.equal(body.likes, 2); assert.deepEqual(body.versions, { '1.0.0': 1, '1.1.0': 2 })
  assert.deepEqual(body.devices, [{ device: 'MPC Live II', os: '3.9.1', n: 2 }])           // two people, one device and OS
  assert.ok(body.recent.length >= 3 && /^\d{4}-\d{2}-\d{2}$/.test(body.recent[0].date))
  assert.ok(!/example\.test|"id":"u|email|user_id|name/i.test(text), text)               // no email, user id or name
  assert.deepEqual((await (await mf.dispatchFetch('http://x/api/plugin?id=nothing-here')).json()).working, 0)
  assert.equal((await mf.dispatchFetch('http://x/api/plugin?id=Bad%20Id')).status, 400)
  assert.equal((await mf.dispatchFetch('http://x/api/plugin?id=acid-303', { method: 'POST' })).status, 405)
})

test('one report per person, plugin, version, device and OS', async () => {
  await assert.rejects(report('dup', 'u1', 'acid-303', '1.0.0'))
})

test('one email is one person', async () => {
  await assert.rejects(user('u1x').then(() => db.prepare('INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (\'u1y\', \'x\', \'u1x@example.test\', 1, \'d\', \'d\')').run()))
})

test('deleting a user removes their reports and likes', async () => {
  await db.prepare('PRAGMA foreign_keys = ON').run()
  await db.prepare('DELETE FROM "user" WHERE id = \'u2\'').run()
  const { body } = await get()
  assert.equal(body.counts['acid-303'].working, 1)
})

test('other methods and paths are refused', async () => {
  assert.equal((await mf.dispatchFetch('http://x/api/counts', { method: 'POST' })).status, 405)
  assert.equal((await mf.dispatchFetch('http://x/nope')).status, 404)
  assert.equal((await mf.dispatchFetch('http://x/api/counts', { method: 'OPTIONS' })).status, 204)
})

test('reports from an MPC Sample are counted separately (the catalog\'s MPC Sample view needs them)', async () => {
  await user('s1'); await user('s2')
  const on = (id, u, device) => db.prepare('INSERT INTO working_reports (id, user_id, plugin_id, version, device, os) VALUES (?, ?, ?, ?, ?, ?)').bind(id, u, 'smp-test', '1.0.0', device, '1.3.0').run()
  await on('s-a', 's1', 'MPC Sample'); await on('s-b', 's1', 'mpc sample'); await on('s-c', 's2', 'MPC Live II')
  const { body } = await get()
  assert.equal(body.counts['smp-test'].working, 2)
  assert.equal(body.counts['smp-test'].sample, 1)          // one person, however they spelled it
  assert.equal(body.counts['acid-303'].sample, undefined)  // only present when someone reported on a Sample
})

test('count queries use the indexes (no full scan of the reports table)', async () => {
  for (const sql of ['SELECT plugin_id, COUNT(DISTINCT user_id) FROM working_reports WHERE hidden = 0 GROUP BY plugin_id', 'SELECT plugin_id, COUNT(*) FROM likes GROUP BY plugin_id']) {
    const plan = (await db.prepare('EXPLAIN QUERY PLAN ' + sql).all()).results.map(r => r.detail).join(' | ')
    assert.match(plan, /USING (COVERING )?INDEX/, plan)
  }
})

test('with the edge cache on, counts are served from it for 5 minutes, even while D1 fails', async () => {
  const cmf = new Miniflare({ modules: true, scriptPath: '.build/counts.js', compatibilityDate: '2026-08-01', compatibilityFlags: ['nodejs_compat'], d1Databases: ['DB'] })
  try {
    const cdb = await cmf.getD1Database('DB')
    await applyMigrations(cdb)
    await cdb.prepare('INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt, hidden) VALUES (?, ?, ?, 1, ?, ?, 0)').bind('c1', 'c1', 'c1@example.test', '2026-11-05', '2026-11-05').run()
    await cdb.prepare('INSERT INTO likes (plugin_id, user_id) VALUES (?, ?)').bind('acid-303', 'c1').run()
    const read = async () => { const r = await cmf.dispatchFetch('http://x/api/counts'); return { status: r.status, body: await r.json() } }
    assert.equal((await read()).body.counts['acid-303'].likes, 1)
    await cdb.prepare('DELETE FROM likes').run()
    assert.equal((await read()).body.counts['acid-303'].likes, 1, 'second read comes from the cache, not D1')
    await cdb.prepare('DROP TABLE likes').run()   // D1 now fails for this query
    const stale = await read()
    assert.equal(stale.status, 200); assert.equal(stale.body.counts['acid-303'].likes, 1)
  } finally { await cmf.dispose() }
})

test('likes from the last 7 days are counted as recent_likes, older ones are not', async () => {
  await user('rl1'); await user('rl2'); await user('rl3'); await user('rl4', 1)
  const like = (u, when) => db.prepare(`INSERT INTO likes (plugin_id, user_id, created_at) VALUES ('rl-test', ?, ${when})`).bind(u).run()
  await like('rl1', "datetime('now', '-1 day')"); await like('rl2', "datetime('now', '-6 days')")
  await like('rl3', "datetime('now', '-8 days')"); await like('rl4', "datetime('now')")   // too old; hidden user
  const { body } = await get()
  assert.equal(body.counts['rl-test'].likes, 3)
  assert.equal(body.counts['rl-test'].recent_likes, 2)
  assert.equal(body.counts['smp-test']?.recent_likes, undefined)   // only present when someone liked it in the last 7 days
})
