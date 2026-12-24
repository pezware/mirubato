import { describe, it, expect } from 'vitest'
import worker from '../../../index.js'

const IMMUTABLE = 'public, max-age=31536000, immutable'

// The rule for /assets/* in public/_headers applies to missing files as well.
const assets = (status: number) => ({
  ASSETS: {
    fetch: async () =>
      new Response(status === 200 ? 'code' : null, {
        status,
        headers: { 'Cache-Control': IMMUTABLE },
      }),
  },
})

const cacheControl = async (
  status: number,
  path = '/assets/locale-fr-abc.js'
) => {
  const request = new Request(`https://mirubato.com${path}`)
  const response = await worker.fetch(request, assets(status), {})
  expect(response.status).toBe(status)
  return response.headers.get('Cache-Control')
}

describe('frontend worker', () => {
  it('tells browsers not to keep a missing file', async () => {
    expect(await cacheControl(404)).toBe('no-store')
  })

  it('lets browsers keep a file that exists', async () => {
    expect(await cacheControl(200)).not.toBe('no-store')
  })

  it.each(['/', '/logbook', '/index.html'])(
    'has browsers check for a new version of the page at %s',
    async path => {
      expect(await cacheControl(200, path)).toBe(
        'no-cache, no-store, must-revalidate'
      )
    }
  )
})
