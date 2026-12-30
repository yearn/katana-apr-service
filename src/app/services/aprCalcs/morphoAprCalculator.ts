import _ from 'lodash'
import type { YearnVault } from '../../types'
import { MerklApiService } from '../externalApis/merklApi'
import { YearnApiService } from '../externalApis/yearnApi'
import { ContractReaderService } from '../contractReader'
import type { APRCalculator, RewardCalculatorResult } from './types'
import { KATANA_REWARD_TOKEN_ADDRESSES } from '../katanaRewardTokens'
import { calculateStrategyAPR, dropZeroResults } from './utils'

export class MorphoAprCalculator implements APRCalculator {
  private merklApi: MerklApiService
  private yearnApi: YearnApiService
  private contractReader: ContractReaderService

  constructor() {
    this.merklApi = new MerklApiService()
    this.yearnApi = new YearnApiService()
    this.contractReader = new ContractReaderService()
  }

  async calculateVaultAPRs(
    vaults: YearnVault[]
  ): Promise<Record<string, RewardCalculatorResult[]>> {
    const morphoOpportunities = await this.merklApi.getMorphoOpportunities()

    if (morphoOpportunities === null) return {}

    // Lender Borrowers use a Morpho market. Their rewards are keyed by
    // strategy address and do not require a vault() lookup.
    const directOnly = new Set(
      vaults.flatMap((vault) =>
        vault.strategies
          .filter((strategy) => strategy.name?.includes('Lender Borrower'))
          .map((strategy) => strategy.address.toLowerCase())
      )
    )

    const vaultStrategyPairs = _.chain(vaults)
      .map((vault) => ({
        vault,
        strategies: this.yearnApi.getActiveMorphoStrategies(vault),
      }))
      .filter(({ strategies }) => strategies.length > 0)
      .value()

    const vaultStrategies = vaultStrategyPairs
      .flatMap(({ strategies }) => strategies)
      .filter((address) => !directOnly.has(address.toLowerCase()))

    const mappings = vaultStrategies.length
      ? await this.contractReader.getMorphoVaultsFromStrategies(vaultStrategies)
      : {}
    const strategyToVault = _.mapKeys(mappings, (_, key) => key.toLowerCase())

    // Calculate APRs for each vault
    const resultEntries = _.chain(vaultStrategyPairs)
      .map(({ vault, strategies }) => {
        const vaultResults = _.chain(strategies)
          .flatMap((strategy) => {
            const address = strategy.toLowerCase()
            const poolAddress = strategyToVault[address] ?? ''
            const result = calculateStrategyAPR(
              strategy,
              poolAddress,
              morphoOpportunities,
              'morpho',
              [...KATANA_REWARD_TOKEN_ADDRESSES]
            )

            if (!result) return []
            return poolAddress || directOnly.has(address)
              ? result
              : dropZeroResults(result)
          })
          .value()

        return vaultResults.length > 0 ? [vault.address, vaultResults] : null
      })
      .compact()
      .value() as Array<[string, RewardCalculatorResult[]]>
    return _.fromPairs(resultEntries)
  }
}
