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

import { YearnApiService } from './yearnApi'
import type { YearnVault } from '../../types'

const makeOkResponse = (data: unknown) =>
  Promise.resolve({
    ok: true,
    status: 200,
    json: () => Promise.resolve(data),
  })

describe('YearnApiService', () => {
  it('preserves redirect failures instead of reporting missing vaults', async () => {
    const error = new TypeError('Too many redirects')
    mocks.fetchGet.mockRejectedValueOnce(error)
    await expect(new YearnApiService().getVaults()).rejects.toBe(error)
  })

  it('preserves HTTP failures instead of reporting missing vaults', async () => {
    mocks.fetchGet.mockResolvedValueOnce({ ok: false, status: 503 })
    await expect(new YearnApiService().getVaults()).rejects.toThrow(
      'HTTP error fetching vault list from Kong: 503',
    )
  })

  it('preserves snapshot failures instead of dropping the vault list', async () => {
    mocks.fetchGet.mockResolvedValueOnce({
      ok: true,
      json: async () => [{ chainId: 747474, address: '0xaa', origin: 'yearn',
        inclusion: { isKatana: true } }],
    })
    mocks.fetchGet.mockResolvedValueOnce({ ok: false, status: 502 })
    await expect(new YearnApiService().getVaults()).rejects.toThrow(
      'HTTP error fetching vault snapshot from Kong: 502',
    )
  })

  beforeEach(() => {
    mocks.fetchGet.mockReset()
    mocks.logVaultAprDebug.mockReset()
  })

  it('fetches Katana Yearn vaults from Kong snapshots', async () => {
    mocks.fetchGet.mockImplementation((url: string) => {
      if (url.endsWith('/list/vaults/747474?origin=yearn')) {
        return makeOkResponse([
          {
            chainId: 747474,
            address: '0x00000000000000000000000000000000000000aa',
            origin: 'yearn',
            inclusion: { isKatana: true },
          },
          {
            chainId: 747474,
            address: '0x00000000000000000000000000000000000000bb',
            origin: 'yearn',
            inclusion: { isKatana: false },
          },
        ])
      }

      if (
        url.endsWith(
          '/snapshot/747474/0x00000000000000000000000000000000000000aa',
        )
      ) {
        return makeOkResponse({
          chainId: 747474,
          address: '0x00000000000000000000000000000000000000aa',
          name: 'vbUSDC yVault',
          symbol: 'yvvbUSDC',
          totalAssets: '1000000',
          totalDebt: '800000',
          asset: {
            address: '0x00000000000000000000000000000000000000cc',
            name: 'Vault Bridge USDC',
            symbol: 'vbUSDC',
            decimals: '6',
          },
          meta: {
            displayName: 'USDC yVault',
          },
          apy: {
            net: 0.03,
            weeklyNet: 0.02,
            monthlyNet: 0.01,
            inceptionNet: 0.04,
            pricePerShare: '1000000',
            weeklyPricePerShare: '990000',
            monthlyPricePerShare: '980000',
          },
          tvl: {
            close: 100,
          },
          fees: {
            managementFee: 25,
            performanceFee: 1000,
          },
          composition: [
            {
              address: '0x00000000000000000000000000000000000000dd',
              name: 'Morpho Strategy',
              status: 'active',
              currentDebt: '640000',
              totalGain: '2',
              totalLoss: '1',
              lastReport: '123',
              latestReportApr: 0.75,
              performance: {
                oracle: {
                  apr: 0,
                  apy: 0,
                },
              },
              performanceFee: '0',
            },
          ],
        })
      }

      throw new Error(`Unexpected fetch URL: ${url}`)
    })

    const service = new YearnApiService()
    const vaults = await service.getVaults(config.katanaChainId)

    expect(vaults).toHaveLength(1)
    expect(vaults[0]).toMatchObject({
      address: '0x00000000000000000000000000000000000000aa',
      name: 'USDC yVault',
      symbol: 'yvvbUSDC',
      chainID: 747474,
      apr: {
        type: 'v3:averaged',
        netAPR: 0.01,
        fees: {
          management: 0.0025,
          performance: 0.1,
          maxFee: 0.5,
        },
        pricePerShare: {
          today: 1,
          weekAgo: 0.99,
          monthAgo: 0.98,
        },
      },
      tvl: {
        totalAssets: '1000000',
        tvl: 100,
        price: 100,
      },
    })
    expect(vaults[0].strategies).toEqual([
      {
        address: '0x00000000000000000000000000000000000000dd',
        name: 'Morpho Strategy',
        status: 'active',
        netAPR: 0,
        strategyRewardsAPR: null,
        rewardToken: null,
        underlyingContract: null,
        details: {
          totalDebt: '640000',
          totalGain: '2',
          totalLoss: '1',
          lastReport: 123,
          performanceFee: 0,
          debtRatio: 6400,
        },
      },
    ])
    expect(mocks.fetchGet).toHaveBeenCalledTimes(2)
    expect(mocks.logVaultAprDebug).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'vault_fetch',
        reason: 'fetched_from_kong',
      }),
    )
  })

  it.each([
    [{ currentDebt: '0', totalDebt: '10' }, '0'],
    [{ currentDebt: 0 }, '0'],
    [{ currentDebt: '0x00' }, '0'],
    [{ totalDebt: '000' }, '0'],
    [{ currentDebt: '1', totalDebt: '0' }, '1'],
    [{ totalDebt: '9007199254740993' }, '9007199254740993'],
    [{}, null],
    [{ currentDebt: null }, null],
    [{ currentDebt: '' }, null],
    [{ currentDebt: '  ' }, null],
    [{ currentDebt: 'invalid', totalDebt: '0' }, null],
    [{ currentDebt: '-1' }, null],
    [{ currentDebt: false }, null],
    [{ currentDebt: 1.5 }, null],
    [{ currentDebt: Number.MAX_SAFE_INTEGER + 1 }, null],
  ] as const)('distinguishes zero and unknown debt for %j', async (debt, expected) => {
    const address = '0x00000000000000000000000000000000000000aa'
    const strategy = {
      address: '0x00000000000000000000000000000000000000bb',
      name: 'Morpho USDC Compounder',
      status: 'inactive',
      ...debt,
    }
    mocks.fetchGet.mockImplementationOnce(() => makeOkResponse({
      address,
      name: 'USDC yVault',
      symbol: 'yvvbUSDC',
      totalAssets: '10000000000000000000',
      composition: [strategy],
    }))

    const service = new YearnApiService()
    const vault = await service.getVaultByAddress(address)
    expect(vault?.strategies[0].details?.totalDebt).toBe(expected)
    const active = expected && expected !== '0' ? [strategy.address] : []
    expect(service.getActiveMorphoStrategies(vault!)).toEqual(active)
    expect(service.getMorphoCompounderStrategies(vault!)).toEqual([strategy.address])
  })

  it('selects allocated and unallocated Morpho compounders for estimates', () => {
    const vault: YearnVault = {
      address: '0x00000000000000000000000000000000000000aa',
      symbol: 'yvvbUSDC',
      name: 'USDC yVault',
      chainID: 747474,
      apr: {
        netAPR: 0,
      },
      strategies: [
        {
          address: '0x0000000000000000000000000000000000000001',
          name: 'Morpho Yearn USDC Compounder',
          details: {
            totalDebt: '100',
            totalGain: '0',
            totalLoss: '0',
            lastReport: 0,
          },
        },
        {
          address: '0x0000000000000000000000000000000000000002',
          name: 'Morpho vbWBTC/yvUSDC Lender Borrower',
          details: {
            totalDebt: '100',
            totalGain: '0',
            totalLoss: '0',
            lastReport: 0,
          },
        },
        {
          address: '0x0000000000000000000000000000000000000003',
          name: 'Morpho Inactive USDC Compounder',
          details: {
            totalDebt: '0',
            totalGain: '0',
            totalLoss: '0',
            lastReport: 0,
          },
        },
        {
          address: '0x0000000000000000000000000000000000000004',
          name: 'Steer USDC Compounder',
          details: {
            totalDebt: '100',
            totalGain: '0',
            totalLoss: '0',
            lastReport: 0,
          },
        },
      ],
    }

    const service = new YearnApiService()

    expect(service.getMorphoCompounderStrategies(vault)).toEqual([
      '0x0000000000000000000000000000000000000001',
      '0x0000000000000000000000000000000000000003',
    ])
  })
})
