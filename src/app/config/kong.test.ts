import { describe, expect, it } from 'vitest'
import { resolveKongApiUrl } from './kong'

describe('resolveKongApiUrl', () => {
  it.each([undefined, '', '  '])('uses kong.yearn.fi for %s', (value) => {
    expect(resolveKongApiUrl(value)).toBe('https://kong.yearn.fi/api/rest')
  })

  it('trims whitespace and trailing slashes', () => {
    expect(resolveKongApiUrl(' https://kong.yearn.fi/api/rest/// ')).toBe('https://kong.yearn.fi/api/rest')
  })

  it.each([
    'https://example.com/api/rest',
    'http://localhost:3000/api/rest',
    'https://kong.yearn.fi/custom/api',
  ])('preserves custom base %s', (value) => {
    expect(resolveKongApiUrl(value)).toBe(value)
  })
})
