import { describe, expect, it } from 'vitest'
import openNextConfig from '../open-next.config'
import packageJson from '../package.json'

// Rendering a prerendered page on request throws "location is not defined" when
// the request has `Next-Router-Prefetch: 1` without `RSC: 1`.
describe('Cloudflare prerender cache', () => {
  it('serves prerendered pages from static assets', async () => {
    const override = openNextConfig.default.override?.incrementalCache
    const cache = typeof override === 'function' ? await override() : override

    expect(cache).toMatchObject({ name: 'cf-static-assets-incremental-cache' })
  })

  it('copies the prerendered pages into the assets at build time', () => {
    expect(packageJson.scripts['build:cloudflare']).toContain(
      'opennextjs-cloudflare populateCache',
    )
  })
})
