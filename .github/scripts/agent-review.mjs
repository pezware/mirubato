// Posts the review from the "Agent Review" job in ci.yml and fails on blocking
// findings.
import { pathToFileURL } from 'node:url'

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
      method: 'POST',
      headers: { authorization: `Bearer ${GITHUB_TOKEN}` },
      body: JSON.stringify(body),
    }
  )
  if (!response.ok) throw new Error(`${path} answered ${response.status}`)
  return response.json()
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { PR_NUMBER, REVIEW } = process.env
  const { ok, body } = report(REVIEW)
  await github(`/issues/${PR_NUMBER}/comments`, { body })
  console.log(body)
  if (!ok) process.exit(1)
}
