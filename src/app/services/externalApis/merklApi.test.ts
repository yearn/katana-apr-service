import { beforeEach, describe, expect, it, vi } from 'vitest'
import { config } from '../../config'

const mocks = vi.hoisted(() => ({
  fetchGet: vi.fn(),
  logVaultAprDebug: vi.fn(),
}))

vi.stubGlobal('fetch', mocks.fetchGet)

vi.mock('../aprCalcs/debugLogger', () => ({
  logVaultAprDebug: mocks.logVaultAprDebug,
}))

import { MerklApiService } from './merklApi'

const makeOkResponse = (data: unknown) =>
  Promise.resolve({
    ok: true,
    status: 200,
    json: () => Promise.resolve(data),
  })

const makeErrorResponse = (status: number) =>
  Promise.resolve({
    ok: false,
    status,
    json: () => Promise.reject(new Error('error body')),
  })

describe('MerklApiService', () => {
  beforeEach(() => {
    mocks.fetchGet.mockReset()
    mocks.logVaultAprDebug.mockReset()
  })

  it('falls back to api.merkl.fr when the primary Merkl domain fails', async () => {
    const consoleWarn = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined)
    const primaryError = Object.assign(
      new Error('getaddrinfo ENOTFOUND api.merkl.xyz'),
      { code: 'ENOTFOUND' },
    )
    const fallbackOpportunity = {
      chainId: 747474,
      name: 'Yearn Opportunity',
      tvl: 1_000_000,
      status: 'LIVE',
      identifier: '0x93Fec6639717b6215A48E5a72a162C50DCC40d68',
      campaigns: [],
    }

    mocks.fetchGet
      .mockRejectedValueOnce(primaryError)
      .mockImplementationOnce(() =>
        makeOkResponse({ opportunities: [fallbackOpportunity] }),
      )

    const service = new MerklApiService()
    const opportunities = await service.getYearnOpportunities()

    expect(opportunities).toEqual([fallbackOpportunity])
    expect(mocks.fetchGet).toHaveBeenCalledTimes(2)
    expect(mocks.fetchGet).toHaveBeenNthCalledWith(
      1,
      expect.stringMatching(new RegExp(`${config.merklApiUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/v4/opportunities.*items=100.*page=0`)),
    )
    expect(mocks.fetchGet).toHaveBeenNthCalledWith(
      2,
      expect.stringMatching(/https:\/\/api\.merkl\.fr\/v4\/opportunities.*items=100.*page=0/),
    )
    expect(consoleWarn).toHaveBeenCalledWith(
      expect.stringContaining(
        `Merkl request failed for ${config.merklApiUrl}; trying fallback host:`,
      ),
    )

    consoleWarn.mockRestore()
  })

  it('sends the Merkl API key header on primary and fallback requests', async () => {
    const consoleWarn = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined)
    const primaryError = Object.assign(
      new Error('getaddrinfo ENOTFOUND api.merkl.xyz'),
      { code: 'ENOTFOUND' },
    )

    mocks.fetchGet
      .mockRejectedValueOnce(primaryError)
      .mockImplementationOnce(() => makeOkResponse([]))

    const service = new MerklApiService(config.merklApiUrl, 'merkl-test-key')
    await service.getYearnOpportunities()

    expect(mocks.fetchGet).toHaveBeenCalledTimes(2)
    expect(mocks.fetchGet).toHaveBeenNthCalledWith(
      1,
      expect.stringMatching(
        new RegExp(
          `${config.merklApiUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/v4/opportunities.*items=100.*page=0`,
        ),
      ),
      {
        headers: {
          'X-API-Key': 'merkl-test-key',
        },
      },
    )
    expect(mocks.fetchGet).toHaveBeenNthCalledWith(
      2,
      expect.stringMatching(
        /https:\/\/api\.merkl\.fr\/v4\/opportunities.*items=100.*page=0/,
      ),
      {
        headers: {
          'X-API-Key': 'merkl-test-key',
        },
      },
    )

    consoleWarn.mockRestore()
  })

  it('does not fall back when a custom Merkl base URI is configured', async () => {
    const consoleWarn = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined)
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined)
    const customApiUrl = 'https://merkl-proxy.internal'

    mocks.fetchGet.mockImplementationOnce(() => makeErrorResponse(502))

    const service = new MerklApiService(customApiUrl)
    const opportunities = await service.getYearnOpportunities()

    expect(opportunities).toEqual([])
    expect(mocks.fetchGet).toHaveBeenCalledTimes(1)
    expect(mocks.fetchGet).toHaveBeenCalledWith(
      expect.stringMatching(/https:\/\/merkl-proxy\.internal\/v4\/opportunities.*items=100.*page=0/),
    )
    expect(consoleWarn).not.toHaveBeenCalled()
    expect(consoleError).toHaveBeenCalledWith(
      'Error fetching Yearn opportunities:',
      expect.any(Error),
    )

    consoleWarn.mockRestore()
    consoleError.mockRestore()
  })

  it.each([
    ['sushiswap', 'getSushiOpportunities'],
    ['morpho', 'getMorphoOpportunities'],
  ] as const)('requests only live %s opportunities', async (name, method) => {
    mocks.fetchGet.mockImplementationOnce(() => makeOkResponse([]))

    const service = new MerklApiService()
    expect(await service[method]()).toEqual([])

    expect(mocks.fetchGet).toHaveBeenCalledTimes(1)
    const { pathname, searchParams } = new URL(mocks.fetchGet.mock.calls[0][0])
    expect(pathname).toBe('/v4/opportunities')
    expect(searchParams.get('name')).toBe(name)
    expect(searchParams.getAll('status')).toEqual(['LIVE'])
    expect(searchParams.get('campaigns')).toBe('true')
    expect(searchParams.get('items')).toBe('100')
    expect(searchParams.get('page')).toBe('0')
  })

  it('retries a malformed success response on the next Merkl host', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    mocks.fetchGet
      .mockImplementationOnce(() => makeOkResponse({ error: 'unavailable' }))
      .mockImplementationOnce(() => makeOkResponse({ opportunities: [] }))

    expect(await new MerklApiService().getMorphoOpportunities()).toEqual([])
    expect(mocks.fetchGet).toHaveBeenCalledTimes(2)
    warn.mockRestore()
  })

  it('discards partial pages if a later page is invalid', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const service = new MerklApiService('https://merkl-proxy.internal')
    mocks.fetchGet
      .mockImplementationOnce(() =>
        makeOkResponse(Array(100).fill({ identifier: 'pool', campaigns: [] })),
      )
      .mockImplementationOnce(() => makeOkResponse({ opportunities: null }))

    expect(await service.getSushiOpportunities()).toBeNull()
    error.mockRestore()
  })

  it.each([
    { opportunities: [], total: 101 },
    { opportunities: [] },
    { opportunities: [], total: 100 },
    { opportunities: [{ identifier: 'changed' }], total: 102 },
  ])('restarts on the next host for an inconsistent second page %j', async (secondPage) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const firstPage = Array(100).fill({ identifier: 'partial', campaigns: [] })
    const fallback = [{ identifier: 'complete', campaigns: [] }]
    mocks.fetchGet
      .mockImplementationOnce(() => makeOkResponse({ opportunities: firstPage, total: 101 }))
      .mockImplementationOnce(() => makeOkResponse(secondPage))
      .mockImplementationOnce(() => makeOkResponse({ opportunities: fallback, total: 1 }))

    expect(await new MerklApiService().getMorphoOpportunities()).toEqual(fallback)
    expect(mocks.fetchGet).toHaveBeenCalledTimes(3)
    const retry = new URL(mocks.fetchGet.mock.calls[2][0])
    expect(retry.hostname).toBe('api.merkl.fr')
    expect(retry.searchParams.get('page')).toBe('0')
    warn.mockRestore()
  })

  it.each([100, 101])('stops when all %i declared opportunities arrive', async (total) => {
    const opportunities = Array.from({ length: total }, (_, i) => ({
      identifier: String(i),
      campaigns: [],
    }))
    mocks.fetchGet.mockImplementationOnce(() =>
      makeOkResponse({ opportunities: opportunities.slice(0, 100), total }),
    )
    if (total > 100) {
      mocks.fetchGet.mockImplementationOnce(() => makeOkResponse(opportunities.slice(100)))
    }

    expect(await new MerklApiService().getMorphoOpportunities()).toEqual(opportunities)
    expect(mocks.fetchGet).toHaveBeenCalledTimes(Math.ceil(total / 100))
  })

  it('rejects invalid totals and pages with too many or too few opportunities', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const service = new MerklApiService('https://merkl-proxy.internal')
    for (const total of [null, '0', -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      mocks.fetchGet.mockImplementationOnce(() => makeOkResponse({ opportunities: [], total }))
      expect(await service.getMorphoOpportunities()).toBeNull()
    }
    for (const total of [0, 2]) {
      mocks.fetchGet.mockImplementationOnce(() =>
        makeOkResponse({ opportunities: [{ identifier: 'pool', campaigns: [] }], total }),
      )
      expect(await service.getMorphoOpportunities()).toBeNull()
    }
    error.mockRestore()
  })

  it('fetches additional Merkl pages when the current page is full', async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => ({
      chainId: 747474,
      name: `Opportunity ${index}`,
      tvl: index,
      status: 'LIVE',
      identifier: `0x${String(index).padStart(40, '0')}`,
      campaigns: [],
    }))
    const secondPageOpportunity = {
      chainId: 747474,
      name: 'Opportunity 101',
      tvl: 101,
      status: 'LIVE',
      identifier: '0x0000000000000000000000000000000000000101',
      campaigns: [],
    }

    mocks.fetchGet
      .mockImplementationOnce(() => makeOkResponse(firstPage))
      .mockImplementationOnce(() => makeOkResponse([secondPageOpportunity]))

    const service = new MerklApiService()
    const opportunities = await service.getErc20LogProcessorOpportunities()

    expect(opportunities).toEqual([...firstPage, secondPageOpportunity])
    expect(mocks.fetchGet).toHaveBeenNthCalledWith(
      1,
      expect.stringMatching(/\/v4\/opportunities\?.*items=100.*page=0/),
    )
    expect(mocks.fetchGet).toHaveBeenNthCalledWith(
      2,
      expect.stringMatching(/\/v4\/opportunities\?.*items=100.*page=1/),
    )
  })

  it('combines Yearn vault reward opportunities from log processor and mapping types', async () => {
    const vaultAddress = '0x93Fec6639717b6215A48E5a72a162C50DCC40d68'
    const duplicateCampaignId = 'campaign-log'
    const mappingCampaignId = 'campaign-mapping'
    const blacklistedCampaignId =
      '0xc5a22d022154d5c64ff14b2f4071f134eb83cf159f9f846ad0ba0908a755e86d'

    mocks.fetchGet
      .mockImplementationOnce(() =>
        makeOkResponse([
          {
            chainId: 747474,
            name: 'Yearn ERC20 log processor reward',
            tvl: 1_000_000,
            status: 'LIVE',
            type: 'ERC20LOGPROCESSOR',
            identifier: vaultAddress,
            campaigns: [
              {
                campaignId: duplicateCampaignId,
                amount: '1',
                rewardToken: {
                  address: '0x6E9C1F88a960fE63387eb4b71BC525a9313d8461',
                  symbol: 'KAT',
                  decimals: 18,
                  price: 1,
                },
                startTimestamp: 0,
                endTimestamp: 0,
              },
            ],
            aprRecord: {
              breakdowns: [{ identifier: duplicateCampaignId, value: 1.5 }],
            },
          },
        ]),
      )
      .mockImplementationOnce(() =>
        makeOkResponse([
          {
            id: '166629803376662999264',
            chainId: 747474,
            name: 'Yearn ERC20 mapping reward',
            tvl: 1_000_000,
            status: 'LIVE',
            type: 'ERC20_MAPPING',
            identifier: vaultAddress,
            campaigns: [
              {
                campaignId: duplicateCampaignId,
                amount: '1',
                rewardToken: {
                  address: '0x6E9C1F88a960fE63387eb4b71BC525a9313d8461',
                  symbol: 'KAT',
                  decimals: 18,
                  price: 1,
                },
                startTimestamp: 0,
                endTimestamp: 0,
              },
              {
                campaignId: mappingCampaignId,
                amount: '1',
                rewardToken: {
                  address: '0x6E9C1F88a960fE63387eb4b71BC525a9313d8461',
                  symbol: 'KAT',
                  decimals: 18,
                  price: 1,
                },
                startTimestamp: 0,
                endTimestamp: 0,
              },
              {
                campaignId: blacklistedCampaignId,
                amount: '1',
                rewardToken: {
                  address: '0x6E9C1F88a960fE63387eb4b71BC525a9313d8461',
                  symbol: 'KAT',
                  decimals: 18,
                  price: 1,
                },
                startTimestamp: 0,
                endTimestamp: 0,
              },
            ],
            aprRecord: {
              breakdowns: [
                { identifier: duplicateCampaignId, value: 1.5 },
                { identifier: mappingCampaignId, value: 2.25 },
                { identifier: blacklistedCampaignId, value: 99 },
              ],
            },
          },
        ]),
      )

    const service = new MerklApiService('https://merkl-proxy.internal')
    const opportunities = await service.getYearnVaultRewardOpportunities()

    expect(mocks.fetchGet).toHaveBeenCalledTimes(2)
    expect(mocks.fetchGet).toHaveBeenNthCalledWith(
      1,
      expect.stringMatching(/\/v4\/opportunities\?.*type=ERC20LOGPROCESSOR/),
    )
    expect(mocks.fetchGet).toHaveBeenNthCalledWith(
      2,
      expect.stringMatching(/\/v4\/opportunities\?.*type=ERC20_MAPPING/),
    )
    expect(opportunities).toHaveLength(1)
    expect(
      opportunities[0].campaigns?.map((campaign) => campaign.campaignId),
    ).toEqual([duplicateCampaignId, mappingCampaignId])
    expect(
      opportunities[0].aprRecord?.breakdowns?.map(
        (breakdown) => breakdown.identifier,
      ),
    ).toContain(mappingCampaignId)
    expect(mocks.logVaultAprDebug).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'blacklist_filter',
        vaultAddress,
        blacklistedCampaignIds: [blacklistedCampaignId],
        blacklistedAprBreakdownCampaignIds: [blacklistedCampaignId],
      }),
    )
  })

  it('keeps log processor opportunities when mapping opportunities fail', async () => {
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined)
    const logProcessorOpportunity = {
      chainId: 747474,
      name: 'Yearn ERC20 log processor reward',
      tvl: 1_000_000,
      status: 'LIVE',
      type: 'ERC20LOGPROCESSOR',
      identifier: '0x93Fec6639717b6215A48E5a72a162C50DCC40d68',
      campaigns: [],
    }

    mocks.fetchGet
      .mockImplementationOnce(() => makeOkResponse([logProcessorOpportunity]))
      .mockImplementationOnce(() => makeErrorResponse(500))

    const service = new MerklApiService('https://merkl-proxy.internal')
    const opportunities = await service.getYearnVaultRewardOpportunities()

    expect(opportunities).toEqual([logProcessorOpportunity])
    expect(consoleError).toHaveBeenCalledWith(
      'Error fetching ERC20_MAPPING opportunities:',
      expect.any(Error),
    )

    consoleError.mockRestore()
  })

  it('logs when a blacklist removes the active APR-breakdown campaign', async () => {
    const vaultAddress = '0x93Fec6639717b6215A48E5a72a162C50DCC40d68'
    const blacklistedCampaignId =
      '0xc5a22d022154d5c64ff14b2f4071f134eb83cf159f9f846ad0ba0908a755e86d'
    const retainedCampaignId =
      '0x1111111111111111111111111111111111111111111111111111111111111111'

    mocks.fetchGet.mockImplementation(() =>
      makeOkResponse([
        {
          chainId: 747474,
          name: 'AUSD Opportunity',
          tvl: 1_000_000,
          status: 'LIVE',
          identifier: vaultAddress,
          campaigns: [
            {
              campaignId: blacklistedCampaignId,
              amount: '1',
              rewardToken: {
                address: '0x6E9C1F88a960fE63387eb4b71BC525a9313d8461',
                symbol: 'KAT',
                decimals: 18,
                price: 1,
              },
              startTimestamp: 0,
              endTimestamp: 0,
            },
            {
              campaignId: retainedCampaignId,
              amount: '1',
              rewardToken: {
                address: '0x6E9C1F88a960fE63387eb4b71BC525a9313d8461',
                symbol: 'KAT',
                decimals: 18,
                price: 1,
              },
              startTimestamp: 0,
              endTimestamp: 0,
            },
          ],
          aprRecord: {
            breakdowns: [
              {
                identifier: blacklistedCampaignId,
                value: 12.3,
              },
            ],
          },
        },
      ]),
    )

    const service = new MerklApiService()
    const opportunities = await service.getErc20LogProcessorOpportunities()

    expect(opportunities).toMatchObject([
      { campaigns: [{ campaignId: retainedCampaignId }] },
    ])

    expect(mocks.logVaultAprDebug).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'blacklist_filter',
        vaultAddress,
        reason: 'apr_breakdown_campaign_blacklisted',
        blacklistedCampaigns: 1,
        blacklistedCampaignIds: [blacklistedCampaignId],
        blacklistedAprBreakdownCampaignIds: [blacklistedCampaignId],
      }),
    )
  })

  it('returns an empty array after all Merkl hosts fail', async () => {
    const consoleWarn = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined)
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined)
    const firstError = Object.assign(
      new Error('getaddrinfo ENOTFOUND api.merkl.xyz'),
      { code: 'ENOTFOUND' },
    )

    mocks.fetchGet
      .mockRejectedValueOnce(firstError)
      .mockImplementationOnce(() => makeErrorResponse(404))
      .mockImplementationOnce(() => makeErrorResponse(504))

    const service = new MerklApiService()
    const opportunities = await service.getErc20FixAprOpportunities()

    expect(opportunities).toEqual([])
    expect(mocks.fetchGet).toHaveBeenCalledTimes(3)
    expect(mocks.fetchGet).toHaveBeenNthCalledWith(
      1,
      expect.stringMatching(new RegExp(`${config.merklApiUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/v4/opportunities.*items=100.*page=0`)),
    )
    expect(mocks.fetchGet).toHaveBeenNthCalledWith(
      2,
      expect.stringMatching(/https:\/\/api\.merkl\.fr\/v4\/opportunities.*items=100.*page=0/),
    )
    expect(mocks.fetchGet).toHaveBeenNthCalledWith(
      3,
      expect.stringMatching(/https:\/\/api-merkl\.angle\.money\/v4\/opportunities.*items=100.*page=0/),
    )
    expect(consoleWarn).toHaveBeenCalledTimes(2)
    expect(consoleError).toHaveBeenCalledWith(
      'Error fetching ERC20 Fixed APR opportunities:',
      expect.any(Error),
    )

    consoleWarn.mockRestore()
    consoleError.mockRestore()
  })

  it.each([
    'getSushiOpportunities',
    'getMorphoOpportunities',
    'getErc20LogProcessorOpportunities',
  ] as const)('%s returns null on failure and [] when empty', async (method) => {
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined)
    const service = new MerklApiService('https://merkl-proxy.internal')

    mocks.fetchGet.mockImplementationOnce(() => makeErrorResponse(502))
    expect(await service[method]()).toBeNull()

    for (const invalid of [
      { error: 'unavailable' },
      { opportunities: {} },
      [{}],
      { opportunities: [], total: 1 },
    ]) {
      mocks.fetchGet.mockImplementationOnce(() => makeOkResponse(invalid))
      expect(await service[method]()).toBeNull()
    }

    mocks.fetchGet.mockImplementationOnce(() => makeOkResponse([]))
    expect(await service[method]()).toEqual([])

    mocks.fetchGet.mockImplementationOnce(() => makeOkResponse({ opportunities: [], total: 0 }))
    expect(await service[method]()).toEqual([])

    consoleError.mockRestore()
  })
})
