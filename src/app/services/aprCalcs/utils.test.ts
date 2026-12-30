import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Opportunity } from './types'

const mocks = vi.hoisted(() => ({
  logVaultAprDebug: vi.fn(),
}))

vi.mock('./debugLogger', () => ({
  logVaultAprDebug: mocks.logVaultAprDebug,
}))

import { calculateStrategyAPR, calculateYearnVaultRewardsAPR } from './utils'

const VAULT_ADDRESS = '0x00000000000000000000000000000000000000aa'
const WRAPPED_KAT_ADDRESS = '0x00000000000000000000000000000000000000bb'
const NON_ALLOWLIST_TOKEN = '0x00000000000000000000000000000000000000cc'

const makeOpportunity = (overrides: Partial<Opportunity> = {}): Opportunity => ({
  name: 'Test Opportunity',
  identifier: VAULT_ADDRESS,
  campaigns: [
    {
      campaignId: 'campaign-1',
      rewardToken: {
        address: WRAPPED_KAT_ADDRESS,
        symbol: 'KAT',
        decimals: 18,
      },
    },
  ],
  aprRecord: {
    breakdowns: [
      {
        identifier: 'campaign-1',
        value: 12.5,
      },
    ],
  },
  ...overrides,
})

describe('calculateYearnVaultRewardsAPR', () => {
  beforeEach(() => {
    mocks.logVaultAprDebug.mockClear()
  })

  it('returns zero placeholder when no opportunity is found', () => {
    const results = calculateYearnVaultRewardsAPR(
      'Vault',
      VAULT_ADDRESS,
      [],
      'yearn',
      [WRAPPED_KAT_ADDRESS],
    )

    expect(results).toEqual([
      {
        vaultName: 'Vault',
        vaultAddress: VAULT_ADDRESS,
        poolType: 'yearn',
        breakdown: {
          apr: 0,
          token: {
            address: '',
            symbol: '',
            decimals: 0,
          },
          weight: 0,
        },
      },
    ])
    expect(mocks.logVaultAprDebug).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'opportunity_lookup',
        reason: 'opportunity_missing',
      }),
    )
    expect(mocks.logVaultAprDebug).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'result_summary',
        reason: 'opportunity_missing',
      }),
    )
  })

  it('returns zero placeholder when opportunity has no campaigns', () => {
    const results = calculateYearnVaultRewardsAPR(
      'Vault',
      VAULT_ADDRESS,
      [makeOpportunity({ campaigns: [] })],
      'yearn',
      [WRAPPED_KAT_ADDRESS],
    )

    expect(results).toEqual([
      {
        vaultName: 'Vault',
        vaultAddress: VAULT_ADDRESS,
        poolType: 'yearn',
        breakdown: {
          apr: 0,
          token: {
            address: '',
            symbol: '',
            decimals: 0,
          },
          weight: 0,
        },
      },
    ])
    expect(mocks.logVaultAprDebug).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'result_summary',
        reason: 'opportunity_has_no_campaigns',
      }),
    )
  })

  it('returns a zero placeholder when campaigns have no APR breakdown match', () => {
    const results = calculateYearnVaultRewardsAPR(
      'Vault',
      VAULT_ADDRESS,
      [
        makeOpportunity({
          aprRecord: {
            breakdowns: [],
          },
        }),
      ],
      'yearn',
      [WRAPPED_KAT_ADDRESS],
    )

    expect(results).toEqual([
      {
        vaultName: 'Vault',
        vaultAddress: VAULT_ADDRESS,
        poolType: 'yearn',
        breakdown: {
          apr: 0,
          token: {
            address: '',
            symbol: '',
            decimals: 0,
          },
          weight: 0,
        },
      },
    ])
    expect(mocks.logVaultAprDebug).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'campaign_apr_match',
        aprBreakdownMatched: false,
      }),
    )
    expect(mocks.logVaultAprDebug).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'result_summary',
        reason: 'no_matching_campaigns_after_filters',
      }),
    )
  })

  it('returns a zero placeholder when APR exists but reward token is filtered out', () => {
    const results = calculateYearnVaultRewardsAPR(
      'Vault',
      VAULT_ADDRESS,
      [
        makeOpportunity({
          campaigns: [
            {
              campaignId: 'campaign-1',
              rewardToken: {
                address: NON_ALLOWLIST_TOKEN,
                symbol: 'OTHER',
                decimals: 18,
              },
            },
          ],
        }),
      ],
      'yearn',
      [WRAPPED_KAT_ADDRESS],
    )

    expect(results).toEqual([
      {
        vaultName: 'Vault',
        vaultAddress: VAULT_ADDRESS,
        poolType: 'yearn',
        breakdown: {
          apr: 0,
          token: {
            address: '',
            symbol: '',
            decimals: 0,
          },
          weight: 0,
        },
      },
    ])
    expect(mocks.logVaultAprDebug).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'token_filter',
        tokenMatched: false,
        reason: 'reward_token_filtered',
      }),
    )
  })

  it('returns campaign APR breakdown when campaign and token match', () => {
    const results = calculateYearnVaultRewardsAPR(
      'Vault',
      VAULT_ADDRESS,
      [makeOpportunity()],
      'yearn',
      [WRAPPED_KAT_ADDRESS],
    )

    expect(results).toEqual([
      {
        vaultName: 'Vault',
        vaultAddress: VAULT_ADDRESS,
        poolType: 'yearn',
        breakdown: {
          apr: 12.5,
          token: {
            address: WRAPPED_KAT_ADDRESS,
            symbol: 'KAT',
            decimals: 18,
          },
          weight: 0,
        },
      },
    ])
    expect(mocks.logVaultAprDebug).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'result_summary',
        reason: 'apr_calculated',
        acceptedCampaigns: 1,
      }),
    )
  })

  it('prefers an exact identifier match over an earlier prefixed match', () => {
    const results = calculateYearnVaultRewardsAPR(
      'Vault',
      VAULT_ADDRESS,
      [
        makeOpportunity({
          identifier: `${VAULT_ADDRESS}JUMPER`,
          campaigns: [],
          aprRecord: { breakdowns: [] },
        }),
        makeOpportunity(),
      ],
      'yearn',
      [WRAPPED_KAT_ADDRESS],
    )

    expect(results).toEqual([
      {
        vaultName: 'Vault',
        vaultAddress: VAULT_ADDRESS,
        poolType: 'yearn',
        breakdown: {
          apr: 12.5,
          token: {
            address: WRAPPED_KAT_ADDRESS,
            symbol: 'KAT',
            decimals: 18,
          },
          weight: 0,
        },
      },
    ])

    expect(mocks.logVaultAprDebug).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'opportunity_lookup',
        opportunityIdentifier: VAULT_ADDRESS,
        reason: 'opportunity_found',
      }),
    )
  })
})

describe('calculateStrategyAPR', () => {
  const poolAddress = '0x00000000000000000000000000000000000000ee'
  const calculateMatches = (...opportunities: Opportunity[]) =>
    calculateStrategyAPR(
      VAULT_ADDRESS,
      poolAddress,
      opportunities,
      'morpho',
      WRAPPED_KAT_ADDRESS,
    )
  const calculate = (overrides: Partial<Opportunity>) =>
    calculateMatches(makeOpportunity(overrides))

  it('prefers a live direct zero over a positive pool and preserves an incomplete direct rate', () => {
    const pool = makeOpportunity({ identifier: poolAddress })
    const zero = makeOpportunity({
      aprRecord: { breakdowns: [{ identifier: 'campaign-1', value: 0 }] },
    })
    expect(calculateMatches(pool, zero)).toMatchObject([{ breakdown: { apr: 0 } }])
    expect(
      calculateMatches(pool, makeOpportunity({ aprRecord: undefined })),
    ).toBeNull()
  })

  it('counts each campaign once across matching results and ignores suffix variants', () => {
    const first = makeOpportunity()
    const repeated = makeOpportunity({
      campaigns: [{ ...first.campaigns![0], campaignId: 'CAMPAIGN-1' }],
    })
    const second = makeOpportunity({
      campaigns: [{ ...first.campaigns![0], campaignId: 'campaign-2' }],
      aprRecord: { breakdowns: [{ identifier: 'campaign-2', value: 2.5 }] },
    })
    const suffix = makeOpportunity({
      identifier: VAULT_ADDRESS + 'JUMPER',
      aprRecord: { breakdowns: [{ identifier: 'campaign-1', value: 99 }] },
    })
    for (const matches of [
      [suffix, first, repeated, second],
      [second, repeated, first, suffix],
    ]) {
      expect(calculateMatches(...matches)).toMatchObject([
        { breakdown: { apr: 15 } },
      ])
    }
  })

  it('keeps the rate unknown when exact matches are incomplete or disagree', () => {
    const live = makeOpportunity()
    const incomplete = makeOpportunity({
      campaigns: [{ ...live.campaigns![0], campaignId: 'missing' }],
    })
    const conflicting = makeOpportunity({
      aprRecord: { breakdowns: [{ identifier: 'campaign-1', value: 0 }] },
    })
    for (const other of [incomplete, conflicting]) {
      expect(calculateMatches(live, other)).toBeNull()
      expect(calculateMatches(other, live)).toBeNull()
    }
    expect(
      calculate({
        aprRecord: {
          breakdowns: [
            { identifier: 'campaign-1', value: 0 },
            { identifier: 'CAMPAIGN-1', value: 12.5 },
          ],
        },
      }),
    ).toBeNull()
  })

  it('returns the same token breakdowns when two KAT aliases arrive in either order', () => {
    const direct = makeOpportunity()
    const alias = makeOpportunity({
      campaigns: [
        {
          campaignId: 'campaign-2',
          rewardToken: { address: poolAddress, symbol: 'wKAT', decimals: 18 },
        },
      ],
      aprRecord: { breakdowns: [{ identifier: 'campaign-2', value: 1 }] },
    })
    const rewards = (opportunities: Opportunity[]) =>
      calculateStrategyAPR(VAULT_ADDRESS, '', opportunities, 'morpho', [
        WRAPPED_KAT_ADDRESS,
        poolAddress,
      ])

    const both = rewards([direct, alias])
    expect(both).toHaveLength(2)
    expect(rewards([alias, direct])).toEqual(both)
  })

  it.each([
    ['missing campaigns', { campaigns: undefined }],
    ['missing record', { aprRecord: undefined }],
    ['empty record', { aprRecord: { breakdowns: [] } }],
    ['unmatched ID', { aprRecord: { breakdowns: [{ identifier: 'other', value: 1 }] } }],
    ['invalid APR', { aprRecord: { breakdowns: [{ identifier: 'campaign-1', value: NaN }] } }],
    ['negative APR', { aprRecord: { breakdowns: [{ identifier: 'campaign-1', value: -1 }] } }],
  ] satisfies [string, Partial<Opportunity>][])('keeps incomplete campaign data unknown for %s', (_, overrides) => {
    expect(calculate(overrides)).toBeNull()
  })

  it('accepts an explicit zero breakdown for a live campaign', () => {
    const result = calculate({
      aprRecord: { breakdowns: [{ identifier: 'campaign-1', value: 0 }] },
    })
    expect(result).toMatchObject([{ breakdown: { apr: 0, token: { symbol: 'KAT' } } }])
  })

  it('requires breakdowns only for currently active KAT campaigns', () => {
    const now = Math.floor(Date.now() / 1000)
    const campaign = makeOpportunity().campaigns![0]
    const ended = { ...campaign, campaignId: 'ended', endTimestamp: now }
    const future = { ...campaign, campaignId: 'future', startTimestamp: now + 3600 }
    const missing = { ...campaign, campaignId: 'missing' }

    expect(calculate({ campaigns: [ended, future] }))
      .toMatchObject([{ breakdown: { apr: 0 } }])
    expect(calculate({ campaigns: [campaign, ended, future] }))
      .toMatchObject([{ breakdown: { apr: 12.5 } }])
    expect(calculate({ campaigns: [campaign, missing] })).toBeNull()
  })

  it('returns strategy APR when the opportunity is keyed by strategy address', () => {
    const strategyAddress = '0x00000000000000000000000000000000000000dd'
    const results = calculateStrategyAPR(
      strategyAddress,
      '',
      [
        makeOpportunity({
          identifier: strategyAddress,
        }),
      ],
      'morpho',
      WRAPPED_KAT_ADDRESS,
    )

    expect(results).toEqual([
      {
        strategyAddress,
        poolAddress: '',
        poolType: 'morpho',
        breakdown: {
          apr: 12.5,
          token: {
            address: WRAPPED_KAT_ADDRESS,
            symbol: 'KAT',
            decimals: 18,
          },
          weight: 0,
        },
      },
    ])
  })

  it('returns a zero placeholder when both strategy and pool mappings miss', () => {
    const results = calculateStrategyAPR(
      '0x00000000000000000000000000000000000000dd',
      '',
      [],
      'morpho',
      WRAPPED_KAT_ADDRESS,
    )

    expect(results).toEqual([
      {
        strategyAddress: '0x00000000000000000000000000000000000000dd',
        poolAddress: '',
        poolType: 'morpho',
        breakdown: {
          apr: 0,
          token: {
            address: '',
            symbol: '',
            decimals: 0,
          },
          weight: 0,
        },
      },
    ])
  })

  it('returns a zero placeholder when the pool has no matching opportunity APR', () => {
    const results = calculateStrategyAPR(
      '0x00000000000000000000000000000000000000dd',
      '0x00000000000000000000000000000000000000ee',
      [
        makeOpportunity({
          identifier: '0x00000000000000000000000000000000000000ee',
          campaigns: [],
          aprRecord: {
            breakdowns: [],
          },
        }),
      ],
      'sushi',
      WRAPPED_KAT_ADDRESS,
    )

    expect(results).toEqual([
      {
        strategyAddress: '0x00000000000000000000000000000000000000dd',
        poolAddress: '0x00000000000000000000000000000000000000ee',
        poolType: 'sushi',
        breakdown: {
          apr: 0,
          token: {
            address: '',
            symbol: '',
            decimals: 0,
          },
          weight: 0,
        },
      },
    ])
  })

  it('prefers the strategy-address opportunity over a pool-address fallback', () => {
    const strategyAddress = '0x00000000000000000000000000000000000000dd'
    const poolAddress = '0x00000000000000000000000000000000000000ee'
    const results = calculateStrategyAPR(
      strategyAddress,
      poolAddress,
      [
        makeOpportunity({
          identifier: poolAddress,
          campaigns: [
            {
              campaignId: 'campaign-1',
              rewardToken: {
                address: WRAPPED_KAT_ADDRESS,
                symbol: 'KAT',
                decimals: 18,
              },
            },
          ],
          aprRecord: {
            breakdowns: [
              {
                identifier: 'campaign-1',
                value: 3,
              },
            ],
          },
        }),
        makeOpportunity({
          identifier: strategyAddress,
          campaigns: [
            {
              campaignId: 'campaign-1',
              rewardToken: {
                address: WRAPPED_KAT_ADDRESS,
                symbol: 'KAT',
                decimals: 18,
              },
            },
          ],
          aprRecord: {
            breakdowns: [
              {
                identifier: 'campaign-1',
                value: 7,
              },
            ],
          },
        }),
      ],
      'sushi',
      WRAPPED_KAT_ADDRESS,
    )

    expect(results).toEqual([
      {
        strategyAddress,
        poolAddress,
        poolType: 'sushi',
        breakdown: {
          apr: 7,
          token: {
            address: WRAPPED_KAT_ADDRESS,
            symbol: 'KAT',
            decimals: 18,
          },
          weight: 0,
        },
      },
    ])
  })
})
