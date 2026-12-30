import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { multicall } from '@wagmi/core'
import { zeroAddress } from 'viem'
import type { Opportunity } from './aprCalcs/types'
import { DataCacheService } from './dataCache'
import { MorphoApiService } from './externalApis/morphoApi'
import { CANONICAL_KAT_ADDRESS } from './katanaRewardTokens'

vi.mock('@wagmi/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@wagmi/core')>()),
  multicall: vi.fn(),
}))

const VAULT = '0x00000000000000000000000000000000000000aa'
const STRATEGY = '0x00000000000000000000000000000000000000bb'
const POOL = '0x00000000000000000000000000000000000000cc'
const SIBLING = '0x00000000000000000000000000000000000000dd'
const STORED_KAT = 0.0057
const MORPHO_APR = 0.060718

// Only the selected call for STRATEGY returns an unset address. Other
// strategies in the same multicall still resolve to a working pool.
const mockMappings = (unsetMethod?: 'vault' | 'STEER_LP' | 'pool') => {
  vi.mocked(multicall).mockImplementation(async (_, { contracts }) =>
    contracts.map(({ address, functionName }) => {
      if (address.toLowerCase() === STRATEGY && functionName === unsetMethod) {
        return { status: 'success', result: zeroAddress }
      }
      return { status: 'success', result: functionName === 'STEER_LP' ? address : POOL }
    }),
  )
}

// Keep the contract reader, Kong mapper, Merkl filters and calculators in the test.
const calculate = async (
  composition: object[],
  {
    direct = [],
    pools = [],
    morpho = [],
    ...snapshot
  }: {
    direct?: Opportunity[]
    pools?: Opportunity[]
    morpho?: Opportunity[] | { opportunities: Opportunity[]; total: number }
    totalAssets?: string
  } = {},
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
        ...snapshot,
        composition,
      })
    }
    if (searchParams.get('type') === 'ERC20LOGPROCESSOR') {
      return Response.json(direct)
    }
    if (searchParams.get('name') === 'morpho') return Response.json(morpho)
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
const otherToken = { address: POOL, symbol: 'OTHER', decimals: 18 }
const wrappedKat = {
  address: '0x3ba1fbC4c3aEA775d335b31fb53778f46FD3a330',
  symbol: 'wKAT',
  decimals: 18,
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
  campaigns: [{ campaignId: 'other', rewardToken: otherToken }],
  aprRecord: { breakdowns: [{ identifier: 'other', value: 3 }] },
}

describe('strategy APRs from Kong and Merkl', () => {
  beforeEach(() => {
    mockMappings()
    vi.spyOn(MorphoApiService.prototype, 'getVaultAprEstimates').mockResolvedValue({
      [POOL]: { baseAPY: 0.052, rewardsAPR: 0.01 },
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it.each([
    ['vault', compounder],
    ['STEER_LP', strategy],
    ['pool', strategy],
  ] as const)(
    'preserves stored KAT only for the strategy with a zero %s address',
    async (method, target) => {
      mockMappings(method)
      const vault = await calculate([target, { ...target, address: SIBLING }])

      expect(vault.strategies).toMatchObject([
        {
          address: STRATEGY,
          strategyRewardsAPR: STORED_KAT,
          rewardToken: katCampaign.rewardToken,
        },
        { address: SIBLING, strategyRewardsAPR: 0, rewardToken: null },
      ])
      if (method === 'vault') {
        expect(vault.strategies[0].morphoUnderlyingAPR?.morphoVaultAddress).toBeNull()
        expect(vault.strategies[1].netAPR).toBeCloseTo(MORPHO_APR, 6)
      }
    },
  )

  it.each([
    ['vault', compounder],
    ['pool', strategy],
  ] as const)('keeps direct rewards with a zero %s address', async (method, target) => {
    mockMappings(method)
    const vault = await calculate([target], { direct: [live], morpho: [live] })
    expect(vault.strategies[0].strategyRewardsAPR).toBe(0.015)
    expect(vault.strategies[0].underlyingContract).toBeNull()
  })

  it('accepts wrapped KAT on its own at the mapped Morpho vault', async () => {
    const reward = {
      ...live,
      identifier: POOL,
      campaigns: [{ ...katCampaign, rewardToken: wrappedKat }],
    }
    const vault = await calculate([compounder], { morpho: [reward] })
    expect(vault.strategies[0]).toMatchObject({
      strategyRewardsAPR: 0.015,
      rewardToken: wrappedKat,
    })
  })

  it.each([
    { token: otherToken, stored: STORED_KAT },
    { token: otherToken, stored: null },
    { token: wrappedKat, stored: STORED_KAT },
    { token: wrappedKat, stored: null },
  ])(
    'preserves $stored when the same active campaign reports KAT and $token.symbol at the same APR',
    async ({ token, stored }) => {
      const conflict = {
        ...live,
        campaigns: [{ campaignId: 'KAT', rewardToken: token }],
      }
      const performance = { estimated: { components: { katRewardsAPR: stored } } }
      for (const matches of [[conflict, live], [live, conflict]]) {
        for (const target of [strategy, compounder]) {
          const vault = await calculate([{ ...target, performance }], {
            direct: matches,
            morpho: matches,
          })
          expect(vault.strategies[0].strategyRewardsAPR).toBe(stored)
          expect(vault.strategies[0].rewardToken).toEqual(
            stored === null ? null : katCampaign.rewardToken,
          )
        }
      }
    },
  )

  it.each([
    { total: 1, stored: STORED_KAT, expected: STORED_KAT },
    { total: 1, stored: null, expected: null },
    { total: 0, stored: STORED_KAT, expected: 0 },
  ])(
    'handles an empty Morpho page reporting $total opportunities with stored KAT $stored',
    async ({ total, stored, expected }) => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const lender = {
        ...strategy,
        name: 'Morpho WBTC Lender Borrower',
        performance: { estimated: { components: { katRewardsAPR: stored } } },
      }
      const vault = await calculate([lender], { morpho: { opportunities: [], total } })

      expect(vault.strategies[0].strategyRewardsAPR).toBe(expected)
      expect(vault.strategies[0].rewardToken).toEqual(
        expected === STORED_KAT ? katCampaign.rewardToken : null,
      )
    },
  )

  it('ignores an expired token conflict and keeps a live direct zero over pool KAT', async () => {
    const direct = {
      ...live,
      campaigns: [
        { ...katCampaign, rewardToken: otherToken, endTimestamp: 1 },
        katCampaign,
      ],
      aprRecord: { breakdowns: [{ identifier: 'kat', value: 0 }] },
    }
    const vault = await calculate([strategy], {
      direct: [direct],
      pools: [{ ...live, identifier: POOL }],
    })
    expect(vault.strategies[0]).toMatchObject({
      strategyRewardsAPR: 0,
      rewardToken: katCampaign.rewardToken,
    })
  })

  it.each([undefined, '0', 'invalid'])(
    'withholds vault APR for positive debt and total assets %s',
    async (totalAssets) => {
      const vault = await calculate([compounder], { totalAssets })
      const result = vault.strategies[0]

      expect(result.details?.totalDebt).toBe('1')
      expect(result.netAPR).toBeCloseTo(MORPHO_APR, 6)
      expect(result.morphoUnderlyingAPR?.estimatedAPY).toBeCloseTo(0.062561, 6)
      expect(vault.apr?.forwardAPR?.netAPR).toBeNull()
      expect(vault.apr?.forwardAPR?.morphoUnderlying).toBeUndefined()
    },
  )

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
      const vault = await calculate([strategy], { direct: [direct], pools: [pool] })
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
        const vault = await calculate([strategy], { direct: matches })
        expect(vault.strategies[0].strategyRewardsAPR).toBe(expected)
      }
    },
  )
})
