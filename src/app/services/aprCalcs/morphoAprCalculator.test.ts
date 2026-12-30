import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { YearnVault } from '../../types'

const mocks = vi.hoisted(() => ({
  getMorphoOpportunities: vi.fn(),
  getActiveMorphoStrategies: vi.fn(),
  getMorphoVaultsFromStrategies: vi.fn(),
}))

vi.mock('../externalApis/merklApi', () => ({
  MerklApiService: vi.fn().mockImplementation(() => ({
    getMorphoOpportunities: mocks.getMorphoOpportunities,
  })),
}))

vi.mock('../externalApis/yearnApi', () => ({
  YearnApiService: vi.fn().mockImplementation(() => ({
    getActiveMorphoStrategies: mocks.getActiveMorphoStrategies,
  })),
}))

vi.mock('../contractReader', () => ({
  ContractReaderService: vi.fn().mockImplementation(() => ({
    getMorphoVaultsFromStrategies: mocks.getMorphoVaultsFromStrategies,
  })),
}))

import { MorphoAprCalculator } from './morphoAprCalculator'

const VAULT_ADDRESS = '0x00000000000000000000000000000000000000aa'
const STRATEGY_ADDRESS = '0x00000000000000000000000000000000000000bb'
const MORPHO_VAULT_ADDRESS = '0x00000000000000000000000000000000000000cc'
const CANONICAL_KAT_ADDRESS = '0x7F1f4b4b29f5058fA32CC7a97141b8D7e5ABDC2d'
const WRAPPED_KAT_ADDRESS = '0x3ba1fbC4c3aEA775d335b31fb53778f46FD3a330'

const vault: YearnVault = {
  address: VAULT_ADDRESS,
  symbol: 'yvvbWBTC',
  name: 'WBTC yVault',
  chainID: 747474,
  token: {
    address: '0x00000000000000000000000000000000000000dd',
    name: 'Vault Bridge WBTC',
    symbol: 'vbWBTC',
    description: '',
    decimals: 8,
  },
  tvl: {
    totalAssets: '100',
    tvl: 100,
    price: 1,
  },
  strategies: [
    {
      address: STRATEGY_ADDRESS,
      name: 'Morpho vbWBTC/yvUSDC Lender Borrower',
      status: 'active',
      details: {
        totalDebt: '100',
        totalLoss: '0',
        totalGain: '0',
        performanceFee: 0,
        lastReport: 0,
        debtRatio: 10_000,
      },
    },
  ],
  apr: {
    netAPR: 0,
  },
}

describe('MorphoAprCalculator', () => {
  beforeEach(() => {
    mocks.getMorphoOpportunities.mockReset()
    mocks.getActiveMorphoStrategies.mockReset()
    mocks.getMorphoVaultsFromStrategies.mockReset()
  })

  it('includes canonical and wrapped KAT campaign aliases for lender-borrower strategies', async () => {
    mocks.getActiveMorphoStrategies.mockReturnValue([STRATEGY_ADDRESS])
    mocks.getMorphoVaultsFromStrategies.mockResolvedValue({})
    mocks.getMorphoOpportunities.mockResolvedValue([
      {
        identifier: STRATEGY_ADDRESS,
        name: 'Deposit vbWBTC in Morpho vbWBTC/yvUSDC Lender Borrower',
        campaigns: [
          {
            campaignId: 'campaign-canonical',
            rewardToken: {
              address: CANONICAL_KAT_ADDRESS,
              symbol: 'KAT',
              decimals: 18,
            },
          },
          {
            campaignId: 'campaign-wrapped',
            rewardToken: {
              address: WRAPPED_KAT_ADDRESS,
              symbol: 'KAT',
              decimals: 18,
            },
          },
        ],
        aprRecord: {
          breakdowns: [
            { identifier: 'campaign-canonical', value: 1.25 },
            { identifier: 'campaign-wrapped', value: 0.75 },
          ],
        },
      },
    ])

    const calculator = new MorphoAprCalculator()
    const results = await calculator.calculateVaultAPRs([vault])

    expect(results[VAULT_ADDRESS]).toEqual([
      {
        strategyAddress: STRATEGY_ADDRESS,
        poolAddress: '',
        poolType: 'morpho',
        breakdown: {
          apr: 1.25,
          token: {
            address: CANONICAL_KAT_ADDRESS,
            symbol: 'KAT',
            decimals: 18,
          },
          weight: 0,
        },
      },
      {
        strategyAddress: STRATEGY_ADDRESS,
        poolAddress: '',
        poolType: 'morpho',
        breakdown: {
          apr: 0.75,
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

  const compounder = {
    ...vault.strategies[0],
    name: 'Morpho Yearn OG v2 USDT Compounder',
  }

  it('clears ended direct lender rewards without a vault mapping', async () => {
    mocks.getActiveMorphoStrategies.mockReturnValue([STRATEGY_ADDRESS])
    mocks.getMorphoVaultsFromStrategies.mockResolvedValue({})
    mocks.getMorphoOpportunities.mockResolvedValue([])

    const results = await new MorphoAprCalculator().calculateVaultAPRs([vault])
    expect(mocks.getMorphoVaultsFromStrategies).not.toHaveBeenCalled()
    expect(results[VAULT_ADDRESS]).toMatchObject([
      { strategyAddress: STRATEGY_ADDRESS, breakdown: { apr: 0 } },
    ])
  })

  it('only clears the resolved compounder in a partial multicall', async () => {
    const other = '0x00000000000000000000000000000000000000ff'
    mocks.getActiveMorphoStrategies.mockReturnValue([STRATEGY_ADDRESS, other])
    mocks.getMorphoVaultsFromStrategies.mockResolvedValue({
      [STRATEGY_ADDRESS]: MORPHO_VAULT_ADDRESS,
    })
    mocks.getMorphoOpportunities.mockResolvedValue([])

    const results = await new MorphoAprCalculator().calculateVaultAPRs([
      { ...vault, strategies: [compounder, { ...compounder, address: other }] },
    ])
    expect(results[VAULT_ADDRESS]).toMatchObject([
      { strategyAddress: STRATEGY_ADDRESS, breakdown: { apr: 0 } },
    ])
  })

  const calculate = async (
    opportunities: unknown,
    mapping: Record<string, string> = {
      [STRATEGY_ADDRESS]: MORPHO_VAULT_ADDRESS,
    },
  ) => {
    mocks.getActiveMorphoStrategies.mockReturnValue([STRATEGY_ADDRESS])
    mocks.getMorphoVaultsFromStrategies.mockResolvedValue(mapping)
    mocks.getMorphoOpportunities.mockResolvedValue(opportunities)

    const results = await new MorphoAprCalculator().calculateVaultAPRs([
      { ...vault, strategies: [compounder] },
    ])
    return results[VAULT_ADDRESS]?.map((result) => result.breakdown.apr)
  }

  it('returns zero when every lookup succeeds and no campaign is live', async () => {
    expect(await calculate([])).toEqual([0])
  })

  it('drops zero results when the Merkl request fails', async () => {
    expect(await calculate(null)).toBeUndefined()
  })

  it('drops zero results but keeps positive ones when the vault mapping is empty', async () => {
    const liveOpportunity = {
      identifier: STRATEGY_ADDRESS,
      name: 'KAT campaign',
      campaigns: [
        {
          campaignId: 'campaign',
          rewardToken: {
            address: CANONICAL_KAT_ADDRESS,
            symbol: 'KAT',
            decimals: 18,
          },
        },
      ],
      aprRecord: { breakdowns: [{ identifier: 'campaign', value: 1.5 }] },
    }

    expect(await calculate([], {})).toBeUndefined()
    expect(await calculate([liveOpportunity], {})).toEqual([1.5])
  })
})
