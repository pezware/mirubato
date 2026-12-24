import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  BUILDS,
  buildState,
  checkFrontend,
  checkService,
} from './staging-check.mjs'

const run = (name, conclusion = 'success', id = 1) => ({
  id,
  name,
  status: conclusion ? 'completed' : 'in_progress',
  conclusion,
  app: { slug: 'cloudflare-workers-and-pages' },
})
const all = () => BUILDS.map(name => run(name))
const json = (status, body) => async () =>
  new Response(JSON.stringify(body), { status })

test('passes only when every staging build succeeded', () => {
  assert.deepEqual(buildState(all()), { failed: [], waiting: [] })
})

test('a build that never reported is waited for, not counted as green', () => {
  assert.deepEqual(buildState([]).waiting, BUILDS)
  assert.deepEqual(buildState(all().slice(1)).waiting, [BUILDS[0]])
})

test('a running build is waited for', () => {
  const runs = [run(BUILDS[0], null), ...all().slice(1)]
  assert.deepEqual(buildState(runs).waiting, [BUILDS[0]])
})

test('any conclusion other than success fails', () => {
  for (const conclusion of ['failure', 'cancelled', 'skipped', 'neutral']) {
    const runs = [run(BUILDS[0], conclusion), ...all().slice(1)]
    assert.deepEqual(buildState(runs).failed, [BUILDS[0]])
  }
})

test('a retried build is judged by its newest run', () => {
  const runs = [run(BUILDS[0], 'success', 9), run(BUILDS[0], 'failure', 2)]
  assert.deepEqual(buildState([...runs, ...all().slice(1)]).failed, [])
})

test('a check of the same name from another app does not count', () => {
  const fake = { ...run(BUILDS[0]), app: { slug: 'github-actions' } }
  assert.deepEqual(buildState([fake, ...all().slice(1)]).waiting, [BUILDS[0]])
})

test('service must be healthy and must be staging', async () => {
  const url = 'https://api-staging.example/health'
  const good = { status: 'healthy', environment: 'staging' }
  await checkService(url, json(200, good))
  await assert.rejects(checkService(url, json(503, { status: 'degraded' })))
  await assert.rejects(checkService(url, json(200, { status: 'degraded' })))
  await assert.rejects(
    checkService(url, json(200, { ...good, environment: 'production' }))
  )
})

test('frontend must serve its page and the script the page loads', async () => {
  const page = '<div id="root"></div><script type="module" src="/assets/a.js">'
  const site = (html, type) => async url =>
    String(url).includes('/assets/')
      ? new Response('x', { headers: { 'content-type': type } })
      : new Response(html, { headers: { 'content-type': 'text/html' } })
  const url = 'https://staging.example/'
  await checkFrontend(url, site(page, 'application/javascript'))
  // A missing asset falls back to index.html, so it answers 200 as HTML
  await assert.rejects(checkFrontend(url, site(page, 'text/html')))
  await assert.rejects(checkFrontend(url, site('<p>hi</p>', 'text/javascript')))
})
