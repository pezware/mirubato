// Approves pull requests from organization members and Claude Code, and turns on GitHub's
// auto-merge, which then waits for every check that main requires.
// Run by auto-merge.yml, always from the version of this file on main.
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

export const REQUIRED_CHECKS = ['CI Success', 'CodeQL']

const ENABLE = `mutation ($id: ID!, $sha: GitObjectID!) {
  enablePullRequestAutoMerge(input: {
    pullRequestId: $id, expectedHeadOid: $sha, mergeMethod: SQUASH
  }) { clientMutationId }
}`

const DISABLE = `mutation ($id: ID!) {
  disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId }
}`

export async function run(event, api) {
  const { action, pull_request: pr, repository, sender } = event
  const repo = `/repos/${repository.full_name}`
  const sha = pr.head.sha

  const call = async (method, path, body) => {
    const response = await api(method, path, body)
    if (response.status >= 300) {
      throw new Error(`${method} ${path} answered ${response.status}`)
    }
    return response.data
  }

  for (const { login, type } of [pr.user, sender]) {
    // GitHub reserves the "[bot]" ending for apps, so nobody can take this name
    if (login === 'claude[bot]' && type === 'Bot') continue
    const path = `/orgs/${repository.owner.login}/members/${login}`
    const { status } = await api('GET', path)
    if (type !== 'User' || status === 404) {
      console.log(`${login} is not a member, so a person has to approve.`)
      return
    }
    if (status !== 204) throw new Error(`GET ${path} answered ${status}`)
  }

  // Auto-merge waits only for required checks. Without them it would merge
  // at once, so a missing setting has to stop the run.
  const branch = await call('GET', `${repo}/branches/${pr.base.ref}`)
  const required = branch.protection?.required_status_checks?.contexts ?? []
  const missing = REQUIRED_CHECKS.filter(name => !required.includes(name))
  if (missing.length) {
    throw new Error(`${pr.base.ref} does not require: ${missing.join(', ')}`)
  }

  // A new push leaves auto-merge alone, so turning it off by hand lasts. But a
  // push can add workflow changes after auto-merge is on, so those turn it off.
  if (await changesWorkflows()) {
    await disableAutoMerge()
    return
  }
  if (action !== 'synchronize') {
    const { data, status } = await api('POST', '/graphql', {
      query: ENABLE,
      variables: { id: pr.node_id, sha },
    })
    const error = data?.errors?.[0]?.message
    if (error?.includes('clean status')) {
      // Nothing left to wait for. Branch protection still applies here.
      await call('PUT', `${repo}/pulls/${pr.number}/merge`, {
        sha,
        merge_method: 'squash',
      })
      console.log('Everything was green already, so it is merged.')
      return
    }
    if (error || status >= 300) {
      throw new Error(`Could not turn on auto-merge: ${error ?? status}`)
    }
    console.log('Auto-merge is on.')
  }

  await call('POST', `${repo}/pulls/${pr.number}/reviews`, {
    commit_id: sha,
    event: 'APPROVE',
    body: 'Approved automatically: the author is a member of the organization or Claude Code.',
  })
  console.log('Approved.')

  // Reads the current state, because the event can be older than the setting.
  async function disableAutoMerge() {
    const current = await call('GET', `${repo}/pulls/${pr.number}`)
    if (!current.auto_merge) return
    const { data, status } = await api('POST', '/graphql', {
      query: DISABLE,
      variables: { id: pr.node_id },
    })
    const error = data?.errors?.[0]?.message
    if (error || status >= 300) {
      throw new Error(`Could not turn off auto-merge: ${error ?? status}`)
    }
    console.log('Auto-merge is off.')
  }

  // The workflows decide what "green" means, so a person approves and merges
  // those. The app's approval would let the author merge them alone.
  async function changesWorkflows() {
    for (let page = 1; ; page++) {
      const files = await call(
        'GET',
        `${repo}/pulls/${pr.number}/files?per_page=100&page=${page}`
      )
      const found = files.some(file =>
        [file.filename, file.previous_filename].some(name =>
          name?.startsWith('.github/')
        )
      )
      if (found) {
        console.log('This changes .github, so a person has to approve it.')
        return true
      }
      if (files.length < 100) return false
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_API_URL, GITHUB_EVENT_PATH, APP_TOKEN } = process.env
  const api = async (method, path, body) => {
    const response = await fetch(`${GITHUB_API_URL}${path}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${APP_TOKEN}`,
      },
      body: body && JSON.stringify(body),
    })
    const text = await response.text()
    return { status: response.status, data: text ? JSON.parse(text) : null }
  }
  await run(JSON.parse(await readFile(GITHUB_EVENT_PATH, 'utf8')), api)
}
