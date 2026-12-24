// Waits for the Cloudflare staging builds of one commit, then checks that the
// staging services answer. Run by the "Staging Check" job in ci.yml.
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

export const BUILDS = [
  'mirubato-frontendv2-staging',
  'mirubato-api-staging',
  'mirubato-scores-staging',
  'mirubato-dictionary-staging',
  'mirubato-sync-worker-staging',
].map(worker => `Workers Builds: ${worker}`)

const FRONTEND = 'https://staging.mirubato.com/'
const SERVICES = ['api', 'scores', 'dictionary', 'sync'].map(
  name => `https://${name}-staging.mirubato.com/health`
)
const BUILD_TIMEOUT_MS = 20 * 60 * 1000
const HEALTH_ATTEMPTS = 6

export function buildState(checkRuns) {
  const failed = []
  const waiting = []
  for (const name of BUILDS) {
    const newest = checkRuns
      .filter(
        run =>
          run.name === name && run.app.slug === 'cloudflare-workers-and-pages'
      )
      .sort((a, b) => b.id - a.id)[0]
    if (newest?.status !== 'completed') waiting.push(name)
    else if (newest.conclusion !== 'success') failed.push(name)
  }
  return { failed, waiting }
}

const get = async (url, fetcher) => {
  const fresh = new URL(url)
  fresh.searchParams.set('ci', Date.now())
  const response = await fetcher(fresh, { signal: AbortSignal.timeout(20_000) })
  if (!response.ok) throw new Error(`${url} answered ${response.status}`)
  return response
}

export async function checkService(url, fetcher = fetch) {
  const { status, environment } = await (await get(url, fetcher)).json()
  if (status !== 'healthy' || environment !== 'staging') {
    throw new Error(`${url} reports ${status} in ${environment}`)
  }
}

export async function checkFrontend(url, fetcher = fetch) {
  const html = await (await get(url, fetcher)).text()
  const script = html.match(/<script[^>]+src="([^"]+\.js)"/)?.[1]
  if (!html.includes('id="root"') || !script) {
    throw new Error(`${url} does not serve the app`)
  }
  const asset = await get(new URL(script, url), fetcher)
  if (!asset.headers.get('content-type')?.includes('javascript')) {
    throw new Error(`${url} is missing its script ${script}`)
  }
}

async function fetchCheckRuns() {
  const { GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_TOKEN, HEAD_SHA } =
    process.env
  const response = await fetch(
    `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/commits/${HEAD_SHA}/check-runs?per_page=100`,
    { headers: { authorization: `Bearer ${GITHUB_TOKEN}` } }
  )
  if (!response.ok) throw new Error(`GitHub answered ${response.status}`)
  return (await response.json()).check_runs
}

async function waitForBuilds() {
  const deadline = Date.now() + BUILD_TIMEOUT_MS
  for (;;) {
    let waiting = BUILDS
    try {
      const state = buildState(await fetchCheckRuns())
      if (state.failed.length) {
        console.error(`Failed: ${state.failed.join(', ')}`)
        return false
      }
      waiting = state.waiting
    } catch (error) {
      console.log(`Could not read the checks, will retry: ${error.message}`)
    }
    if (!waiting.length) return true
    if (Date.now() > deadline) {
      console.error(`Never finished: ${waiting.join(', ')}`)
      return false
    }
    console.log(`Waiting for ${waiting.join(', ')}`)
    await sleep(15_000)
  }
}

async function retry(check, url) {
  for (let attempt = 1; ; attempt++) {
    try {
      await check(url)
      console.log(`OK ${url}`)
      return true
    } catch (error) {
      console.log(`Attempt ${attempt}: ${error.message}`)
      if (attempt === HEALTH_ATTEMPTS) return false
      await sleep(10_000)
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!(await waitForBuilds())) process.exit(1)
  const results = await Promise.all([
    retry(checkFrontend, FRONTEND),
    ...SERVICES.map(url => retry(checkService, url)),
  ])
  if (results.includes(false)) process.exit(1)
}
