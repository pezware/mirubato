// The "Agent Review" job in ci.yml: "decide" says whether a pull request is a
// feature, "report" posts the review and fails on blocking findings.
import { appendFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const NOT_A_FEATURE =
  /^(fix|docs|style|refactor|perf|test|chore|revert|design|ci|build)(\(.+?\))?!?:/i
const FEATURE = /^feat(\(.+?\))?!?:/i

// A title without a known type counts as a feature, so that a missing prefix
// leads to one review too many rather than one too few.
export function isFeature(title, commitMessages) {
  return (
    !NOT_A_FEATURE.test(title) ||
    commitMessages.some(message => FEATURE.test(message))
  )
}

export function report(output) {
  const { summary, findings } = JSON.parse(output)
  if (!summary || !Array.isArray(findings)) {
    throw new Error('The review is incomplete')
  }
  const ok = !findings.some(({ severity }) => severity === 'blocking')
  const lines = findings.map(
    ({ severity, file, line, problem }) =>
      `- **${severity}** \`${file}${line ? `:${line}` : ''}\` ${problem}`
  )
  const verdict = ok ? 'nothing blocking' : 'has blocking findings'
  const body = [`### Agent review: ${verdict}`, summary, lines.join('\n')]
    .join('\n\n')
    .replaceAll('@', '@\u200b')
  return { ok, body }
}

async function github(path, body) {
  const { GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_TOKEN } = process.env
  const response = await fetch(
    `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}${path}`,
    {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${GITHUB_TOKEN}` },
      body: body && JSON.stringify(body),
    }
  )
  if (!response.ok) throw new Error(`${path} answered ${response.status}`)
  return response.json()
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_OUTPUT, HAS_KEY, PR_NUMBER, PR_TITLE, REVIEW } = process.env
  if (process.argv[2] === 'decide') {
    const commits = []
    for (let page = 1; commits.length === (page - 1) * 100; page++) {
      const query = `per_page=100&page=${page}`
      commits.push(...(await github(`/pulls/${PR_NUMBER}/commits?${query}`)))
    }
    const messages = commits.map(({ commit }) => commit.message)
    const needed = isFeature(PR_TITLE, messages)
    console.log(needed ? 'A feature: needs a review.' : 'Not a feature.')
    if (needed && HAS_KEY !== 'true') {
      throw new Error(
        'Feature reviews need the secret CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY'
      )
    }
    await appendFile(GITHUB_OUTPUT, `needed=${needed}\n`)
  } else {
    const { ok, body } = report(REVIEW)
    await github(`/issues/${PR_NUMBER}/comments`, { body })
    console.log(body)
    if (!ok) process.exit(1)
  }
}
