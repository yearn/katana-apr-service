const KONG_API_URL = 'https://kong.yearn.fi/api/rest'

export function resolveKongApiUrl(value?: string): string {
  return value?.trim().replace(/\/+$/, '') || KONG_API_URL
}
