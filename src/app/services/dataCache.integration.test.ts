import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Opportunity } from './aprCalcs/types'
import { ContractReaderService } from './contractReader'
import { DataCacheService } from './dataCache'
import { MorphoApiService } from './externalApis/morphoApi'
import { CANONICAL_KAT_ADDRESS } from './katanaRewardTokens'

const VAULT = '0x00000000000000000000000000000000000000aa'
const STRATEGY = '0x00000000000000000000000000000000000000bb'
const POOL = '0x00000000000000000000000000000000000000cc'
const STORED_KAT = 0.0057
const MORPHO_APR = 0.060718

// Keep the Kong mapper, Merkl filters, calculators and aggregation in the test.
const calculate = async (
  composition: object[],
  direct: Opportunity[] = [],
  pools: Opportunity[] = [],
) => {
  vi.stubGlobal('fetch', async (url: string) => {
    const { pathname, searchParams } = new URL(url)
    if (pathname.includes('/list/')) {
      return Response.json([
        {
          address: VAULT,
          chainId: 747474,
          origin: 'yearn',
          inclusion: { isKatana: true },
        },
      ])
    }
    if (pathname.includes('/snapshot/')) {
      return Response.json({
        address: VAULT,
        name: 'Test Vault',
        symbol: 'TEST',
        totalAssets: '1000000000000000000',
        composition,
      })
    }
    if (searchParams.get('type') === 'ERC20LOGPROCESSOR') {
      return Response.json(direct)
    }
    if (searchParams.get('name') === 'sushiswap') return Response.json(pools)
    return Response.json([])
  })

  const data = await new DataCacheService().generateVaultAPRData()
  return data[VAULT]
}

const strategy = {
  address: STRATEGY,
  name: 'Steer Strategy',
  currentDebt: '1',
  performance: { estimated: { components: { katRewardsAPR: STORED_KAT } } },
}
const compounder = { ...strategy, name: 'Morpho USDC Compounder' }
const katCampaign = {
  campaignId: 'kat',
  rewardToken: { address: CANONICAL_KAT_ADDRESS, symbol: 'KAT', decimals: 18 },
}
const live: Opportunity = {
  identifier: STRATEGY,
  name: 'Live KAT',
  campaigns: [katCampaign],
  aprRecord: { breakdowns: [{ identifier: 'kat', value: 1.5 }] },
}
const other: Opportunity = {
  identifier: STRATEGY,
  name: 'Other reward',
  campaigns: [
    {
      campaignId: 'other',
      rewardToken: { address: POOL, symbol: 'OTHER', decimals: 18 },
    },
  ],
  aprRecord: { breakdowns: [{ identifier: 'other', value: 3 }] },
}

describe('strategy APRs from Kong and Merkl', () => {
  beforeEach(() => {
    const reader = ContractReaderService.prototype
    const mapping = { [STRATEGY]: POOL }
    vi.spyOn(reader, 'getMorphoVaultsFromStrategies').mockResolvedValue(mapping)
    vi.spyOn(reader, 'getSushiPoolsFromStrategies').mockResolvedValue(mapping)
    vi.spyOn(MorphoApiService.prototype, 'getVaultAprEstimates').mockResolvedValue({
      [POOL]: { baseAPY: 0.052, rewardsAPR: 0.01 },
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it.each([1e18, null])(
    'withholds vault APR for unknown debt %s',
    async (currentDebt) => {
      const vault = await calculate([{ ...compounder, currentDebt }])
      const result = vault.strategies[0]

      expect(result.details?.totalDebt).toBeNull()
      expect(result.strategyRewardsAPR).toBe(STORED_KAT)
      expect(result.netAPR).toBeCloseTo(MORPHO_APR, 6)
      expect(result.morphoUnderlyingAPR?.estimatedAPY).toBeCloseTo(0.062561, 6)
      expect(vault.apr?.forwardAPR?.netAPR).toBeNull()
      expect(vault.apr?.forwardAPR?.morphoUnderlying).toBeUndefined()
    },
  )

  it('withholds a partial vault APR when another allocation is unknown', async () => {
    const vault = await calculate([
      { ...compounder, currentDebt: '500000000000000000' },
      { address: POOL, name: 'Other strategy', currentDebt: 5e17 },
    ])

    expect(vault.strategies[0].netAPR).toBeCloseTo(MORPHO_APR, 6)
    expect(vault.apr?.forwardAPR?.netAPR).toBeNull()
    expect(vault.apr?.forwardAPR?.morphoUnderlying).toBeUndefined()
  })

  it.each([
    ['0', 0],
    ['1000000000000000000', MORPHO_APR],
  ] as const)(
    'weights Morpho APR for known debt %s',
    async (currentDebt, expected) => {
      const vault = await calculate([{ ...compounder, currentDebt }])
      expect(vault.strategies[0].netAPR).toBeCloseTo(MORPHO_APR, 6)
      expect(vault.apr?.forwardAPR?.netAPR).toBeCloseTo(expected, 6)
    },
  )

  it('uses the raw debt share when the allocation rounds to zero basis points', async () => {
    const vault = await calculate([{ ...compounder, currentDebt: '10000000000000' }])
    expect(vault.strategies[0].details?.debtRatio).toBe(0)
    expect(vault.apr?.forwardAPR?.netAPR).toBeCloseTo(MORPHO_APR * 1e-5, 11)
  })

  it.each([
    ['empty', { ...live, campaigns: [] }],
    ['ended', { ...live, campaigns: [{ ...katCampaign, endTimestamp: 1 }] }],
    [
      'scheduled',
      { ...live, campaigns: [{ ...katCampaign, startTimestamp: 4_000_000_000 }] },
    ],
    ['non-KAT', other],
  ] satisfies [string, Opportunity][])(
    'uses pool KAT when the direct campaign is %s',
    async (_, direct) => {
      const pool = { ...live, identifier: POOL }
      const vault = await calculate([strategy], [direct], [pool])
      expect(vault.strategies[0].strategyRewardsAPR).toBe(0.015)
    },
  )

  it.each([
    ['complete', live, 0.015],
    ['incomplete', { ...live, aprRecord: undefined }, STORED_KAT],
  ] as const)(
    'keeps the same %s KAT result in both Merkl response orders',
    async (_, kat, expected) => {
      for (const matches of [
        [kat, other],
        [other, kat],
      ]) {
        const vault = await calculate([strategy], matches)
        expect(vault.strategies[0].strategyRewardsAPR).toBe(expected)
      }
    },
  )
})
