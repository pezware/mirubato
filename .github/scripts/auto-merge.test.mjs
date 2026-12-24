import assert from 'node:assert/strict'
import { test } from 'node:test'
import { REQUIRED_CHECKS, run } from './auto-merge.mjs'

const alice = { login: 'alice', type: 'User' }
const claude = { login: 'claude[bot]', type: 'Bot' }

const event = (action = 'opened') => ({
  action,
  repository: { full_name: 'pezware/mirubato', owner: { login: 'pezware' } },
  sender: alice,
  pull_request: {
    number: 7,
    node_id: 'PR_7',
    user: alice,
    head: { sha: 'abc' },
    base: { ref: 'main' },
  },
})

function github({
  members = ['alice'],
  checks = REQUIRED_CHECKS,
  files = ['api/src/index.ts'],
  enableError,
  autoMerge = null,
  disableError,
} = {}) {
  const calls = []
  const api = async (method, path, body) => {
    if (path.includes('/members/')) {
      return { status: members.includes(path.split('/').pop()) ? 204 : 404 }
    }
    if (path.endsWith('/branches/main')) {
      const protection = { required_status_checks: { contexts: checks } }
      return { status: 200, data: { protection } }
    }
    if (path.includes('/files?')) {
      const page = Number(new URL(path, 'http://x').searchParams.get('page'))
      const data = files.slice((page - 1) * 100, page * 100)
      return { status: 200, data: data.map(filename => ({ filename })) }
    }
    if (method === 'GET' && path.endsWith('/pulls/7')) {
      return { status: 200, data: { auto_merge: autoMerge } }
    }
    if (body?.query?.includes('disablePullRequestAutoMerge')) {
      calls.push('disable')
      const errors = disableError && [{ message: disableError }]
      return { status: 200, data: { errors } }
    }
    calls.push(path === '/graphql' ? 'enable' : path.split('/').pop())
    if (path === '/graphql' && enableError) {
      return { status: 200, data: { errors: [{ message: enableError }] } }
    }
    assert.equal(body.commit_id ?? body.sha ?? 'abc', 'abc')
    return { status: 200, data: {} }
  }
  return { api, calls }
}

test('member: turns auto-merge on before approving', async () => {
  const { api, calls } = github()
  await run(event(), api)
  assert.deepEqual(calls, ['enable', 'reviews'])
})

test('new push: approves again but leaves auto-merge as people set it', async () => {
  const { api, calls } = github()
  await run(event('synchronize'), api)
  assert.deepEqual(calls, ['reviews'])
})

test('author outside the organization: does nothing', async () => {
  const { api, calls } = github({ members: [] })
  await run(event(), api)
  assert.deepEqual(calls, [])
})

test('Claude Code app: treated like a member', async () => {
  const { api, calls } = github()
  const fromClaude = { ...event(), sender: claude }
  fromClaude.pull_request.user = claude
  await run(fromClaude, api)
  assert.deepEqual(calls, ['enable', 'reviews'])
})

test('other bots and Claude look-alikes: does nothing', async () => {
  for (const user of [
    { login: 'dependabot[bot]', type: 'Bot' },
    { login: 'claude', type: 'User' },
    { login: 'claude[bot]', type: 'User' },
  ]) {
    const { api, calls } = github()
    const other = event()
    other.pull_request.user = user
    await run(other, api)
    assert.deepEqual(calls, [])
  }
})

test('push by a non-member to a member pull request: does nothing', async () => {
  const { api, calls } = github()
  await run(
    { ...event('synchronize'), sender: { login: 'mallory', type: 'User' } },
    api
  )
  assert.deepEqual(calls, [])
})

test('an unexpected answer about membership stops the run', async () => {
  const { calls } = github()
  await assert.rejects(run(event(), async () => ({ status: 500 })))
  assert.deepEqual(calls, [])
})

test('stops when main does not require the checks', async () => {
  for (const checks of [[], ['CI Success']]) {
    const { api, calls } = github({ checks })
    await assert.rejects(run(event(), api), /does not require/)
    assert.deepEqual(calls, [])
  }
})

test('workflow changes are approved but left for a person to merge', async () => {
  const many = Array.from({ length: 120 }, (_, i) => `docs/${i}.md`)
  const { api, calls } = github({
    files: [...many, '.github/workflows/ci.yml'],
  })
  await run(event(), api)
  assert.deepEqual(calls, ['reviews'])
})

test('a push that adds workflow changes turns auto-merge off before approving', async () => {
  const { api, calls } = github({
    files: ['.github/workflows/ci.yml'],
    autoMerge: { merge_method: 'squash' },
  })
  await run(event('synchronize'), api)
  assert.deepEqual(calls, ['disable', 'reviews'])
})

test('does not approve workflow changes when auto-merge stays on', async () => {
  const { api, calls } = github({
    files: ['.github/workflows/ci.yml'],
    autoMerge: { merge_method: 'squash' },
    disableError: 'Something went wrong',
  })
  await assert.rejects(run(event('synchronize'), api), /turn off auto-merge/)
  assert.deepEqual(calls, ['disable'])
})

test('already mergeable: merges through branch protection', async () => {
  const { api, calls } = github({
    enableError: 'Pull request Pull request is in clean status',
  })
  await run(event('ready_for_review'), api)
  assert.deepEqual(calls, ['enable', 'merge'])
})

test('any other auto-merge error stops before approving', async () => {
  for (const enableError of [
    'Pull request is in unstable status',
    'Auto merge is not allowed for this repository',
  ]) {
    const { api, calls } = github({ enableError })
    await assert.rejects(run(event(), api))
    assert.deepEqual(calls, ['enable'])
  }
})
