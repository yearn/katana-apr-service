import { isAddress, isAddressEqual } from 'viem'
import type {
  Campaign,
  Opportunity,
  RewardCalculatorResult,
  TokenBreakdown,
  YearnRewardCalculatorResult,
} from './types'
import { logVaultAprDebug } from './debugLogger'

/**
 * Shortens an Ethereum address to display format (0x1234...5678)
 * @param address - The full Ethereum address
 * @param startLength - Number of characters to show at start (default: 4)
 * @param endLength - Number of characters to show at end (default: 4)
 * @returns Shortened address string
 */
const shortenAddress = (
  address: string,
  startLength: number = 4,
  endLength: number = 4
): string => {
  if (!address || address.length <= startLength + endLength + 2) {
    return address
  }
  return `${address.slice(0, 2 + startLength)}...${address.slice(-endLength)}`
}

const safeIsAddressEqual = (left?: string, right?: string): boolean => {
  if (!left || !right) {
    return false
  }
  if (!isAddress(left) || !isAddress(right)) {
    return false
  }
  return isAddressEqual(left as `0x${string}`, right as `0x${string}`)
}

const identifierMatchesAddress = (
  identifier?: string,
  address?: string
): boolean => {
  if (!identifier || !address) {
    return false
  }
  const normalizedIdentifier = identifier.toLowerCase()
  const normalizedAddress = address.toLowerCase()
  return (
    normalizedIdentifier === normalizedAddress ||
    normalizedIdentifier.startsWith(normalizedAddress)
  )
}

const identifierEqualsAddress = (
  identifier?: string,
  address?: string
): boolean => {
  if (!identifier || !address) {
    return false
  }
  return identifier.toLowerCase() === address.toLowerCase()
}

const getCampaignCount = (opportunity: Opportunity): number =>
  opportunity.campaigns?.length || 0

const getAprBreakdownCount = (opportunity: Opportunity): number =>
  Array.isArray(opportunity.aprRecord?.breakdowns)
    ? opportunity.aprRecord.breakdowns.length
    : 0

const findBestOpportunityByAddress = (
  opportunities: Opportunity[],
  address: string
): Opportunity | undefined => {
  const matchingOpportunities = opportunities.filter((opp) =>
    identifierMatchesAddress(opp.identifier, address)
  )

  if (matchingOpportunities.length === 0) {
    return undefined
  }

  const exactMatches = matchingOpportunities.filter((opp) =>
    identifierEqualsAddress(opp.identifier, address)
  )

  return (
    exactMatches.find((opp) => getCampaignCount(opp) > 0) ||
    exactMatches.find((opp) => getAprBreakdownCount(opp) > 0) ||
    matchingOpportunities.find((opp) => getCampaignCount(opp) > 0) ||
    matchingOpportunities.find((opp) => getAprBreakdownCount(opp) > 0) ||
    exactMatches[0] ||
    matchingOpportunities[0]
  )
}

const createZeroStrategyResult = (
  strategyAddress: string,
  poolAddress: string,
  poolType: string
): RewardCalculatorResult[] => [
  {
    strategyAddress,
    poolAddress,
    poolType,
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
]

/**
 * Drops zero-APR results. Used when a lookup failed, because a zero is then
 * unknown rather than an ended campaign.
 */
export const dropZeroResults = (
  results: RewardCalculatorResult[]
): RewardCalculatorResult[] =>
  results.filter((result) => result.breakdown.apr > 0)

const getCampaignApr = (opportunity: Opportunity, id: string): number | null => {
  const breakdowns = opportunity.aprRecord?.breakdowns
  if (!Array.isArray(breakdowns)) return null

  let apr: number | null = null
  for (const entry of breakdowns) {
    if (
      typeof entry?.identifier !== 'string' ||
      entry.identifier.toLowerCase() !== id
    ) {
      continue
    }
    const value = entry.value
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      return null
    }
    if (apr !== null && apr !== value) return null
    apr = value
  }
  return apr
}

/**
 * Collect all active rewards for the preferred identifier. An empty list
 * permits a pool fallback. Incomplete campaign data keeps the rate unknown.
 */
const getStrategyRewardsByAddress = (
  opportunities: Opportunity[],
  address: string,
  targetTokens: string[],
  now: number,
): TokenBreakdown[] | null => {
  const match = findBestOpportunityByAddress(opportunities, address)
  if (!match) return []

  // Keep exact and suffixed identifiers separate, even when both match
  // the same address.
  const rewards = new Map<string, TokenBreakdown>()
  const nonTargetIds = new Set<string>()
  for (const opportunity of opportunities) {
    if (!identifierEqualsAddress(opportunity.identifier, match.identifier)) continue
    if (!Array.isArray(opportunity.campaigns)) return null

    for (const campaign of opportunity.campaigns) {
      const { startTimestamp, endTimestamp, campaignId, rewardToken } = campaign
      if (startTimestamp !== undefined && !Number.isFinite(startTimestamp)) {
        return null
      }
      if (endTimestamp !== undefined && !Number.isFinite(endTimestamp)) return null
      if (startTimestamp !== undefined && startTimestamp > now) continue
      if (endTimestamp !== undefined && endTimestamp <= now) continue
      if (!rewardToken?.address || !isAddress(rewardToken.address)) return null
      const isTarget = targetTokens.some((token) =>
        safeIsAddressEqual(rewardToken.address, token),
      )
      const id = typeof campaignId === 'string' ? campaignId.toLowerCase() : ''
      if (!isTarget) {
        if (id) nonTargetIds.add(id)
        continue
      }
      if (!id) return null
      const apr = getCampaignApr(opportunity, id)
      if (apr === null) return null

      // Merkl queries can overlap. Count a campaign once and never resolve
      // conflicting records by response order.
      const previous = rewards.get(id)
      if (previous) {
        if (
          previous.apr !== apr ||
          !safeIsAddressEqual(previous.token.address, rewardToken.address)
        ) {
          return null
        }
        continue
      }

      rewards.set(id, {
        apr,
        token: {
          address: rewardToken.address,
          symbol: rewardToken.symbol,
          decimals: rewardToken.decimals,
        },
        weight: 0,
      })
    }
  }

  // An active campaign reported as both KAT and another token is ambiguous
  // in either response order. Unrelated campaigns need no APR breakdown.
  for (const id of rewards.keys()) {
    if (nonTargetIds.has(id)) return null
  }

  // The order also determines which reward token the strategy exposes.
  return [...rewards.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, reward]) => reward)
}

export const calculateStrategyAPR = (
  strategyAddress: string,
  poolAddress: string,
  opportunities: Opportunity[],
  poolType: string,
  targetRewardTokenAddress: string | string[],
): RewardCalculatorResult[] | null => {
  const targetTokens = Array.isArray(targetRewardTokenAddress)
    ? targetRewardTokenAddress
    : [targetRewardTokenAddress]
  const now = Math.floor(Date.now() / 1000)

  // A live direct campaign takes precedence even when its APR is zero.
  for (const address of [strategyAddress, poolAddress]) {
    if (!address) continue
    const rewards = getStrategyRewardsByAddress(
      opportunities,
      address,
      targetTokens,
      now,
    )
    if (rewards === null) return null
    if (rewards.length === 0) continue

    return combineTokenBreakdowns(
      rewards.map((breakdown) => ({
        strategyAddress,
        poolAddress,
        poolType,
        breakdown,
      })),
      'strategyAddress',
    )
  }

  console.log(
    `🔍 No active ${poolType} rewards for strategy ${shortenAddress(strategyAddress)}`,
  )
  return createZeroStrategyResult(strategyAddress, poolAddress, poolType)
}

/**
 * Calculates the APR breakdowns for Yearn vault rewards based on the provided vault address,
 * opportunities, pool type, and target reward token address.
 *
 * The function searches for the matching opportunity by vault address, then filters campaigns
 * that reward the specified token. For each matching campaign, it finds the corresponding APR
 * breakdown and constructs a result object containing APR and token details.
 *
 * If no opportunity or campaigns are found, returns a default result with 0 APR and null token details.
 * The final result combines token breakdowns by vault address.
 *
 * @param vaultName - The name of the Yearn vault to calculate rewards for.
 * @param vaultAddress - The address of the Yearn vault to calculate rewards for.
 * @param opportunities - Array of available opportunities containing campaigns and APR records.
 * @param poolType - The type of pool (e.g., 'morpho') for which APR is being calculated.
 * @param targetRewardTokenAddress - Array of addresses of the reward tokens to filter campaigns by.
 * @returns An array of YearnRewardCalculatorResult objects containing APR breakdowns for each matching campaign,
 *          or null if no opportunity is found for the vault address.
 */
export const calculateYearnVaultRewardsAPR = (
  vaultName: string,
  vaultAddress: string,
  opportunities: Opportunity[],
  poolType: string,
  targetRewardTokenAddress: string[]
): YearnRewardCalculatorResult[] | null => {
  const zeroPlaceholderResult: YearnRewardCalculatorResult[] = [
    {
      vaultName,
      vaultAddress,
      poolType,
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
  ]

  if (!vaultAddress) {
    logVaultAprDebug({
      stage: 'result_summary',
      vaultName,
      poolType,
      reason: 'missing_vault_address',
    })
    return null
  }

  const opportunity = findBestOpportunityByAddress(opportunities, vaultAddress)

  logVaultAprDebug({
    stage: 'opportunity_lookup',
    vaultAddress,
    vaultName,
    poolType,
    opportunityIdentifier: opportunity?.identifier,
    campaignsTotal: opportunity?.campaigns?.length || 0,
    opportunitiesTotal: opportunities.length,
    reason: opportunity ? 'opportunity_found' : 'opportunity_missing',
  })

  if (!opportunity?.campaigns?.length) {
    const reason = opportunity ? 'opportunity_has_no_campaigns' : 'opportunity_missing'
    logVaultAprDebug({
      stage: 'result_summary',
      vaultAddress,
      vaultName,
      poolType,
      opportunitiesTotal: opportunities.length,
      campaignsTotal: opportunity?.campaigns?.length || 0,
      acceptedCampaigns: 0,
      reason,
    })
    // Return a result with 0 APR and null token details
    return zeroPlaceholderResult
  }

  const aprBreakdowns = Array.isArray(opportunity.aprRecord?.breakdowns)
    ? opportunity.aprRecord?.breakdowns
    : []

  logVaultAprDebug({
    stage: 'campaign_scan',
    vaultAddress,
    vaultName,
    poolType,
    opportunityIdentifier: opportunity.identifier,
    campaignsTotal: opportunity.campaigns.length,
    aprBreakdownsTotal: aprBreakdowns.length,
    reason: 'scanning_campaigns',
  })

  // First check each campaign to see if its campaignId exists in aprRecord.breakdowns,
  // then confirm the token matches
  const vaultAprValues: Array<{ apr: number; campaign: Campaign }> = []
  if (opportunity.campaigns.length > 0) {
    for (const campaign of opportunity.campaigns) {
      const campaignId = campaign.campaignId
      const aprBreakdown = aprBreakdowns.find(
        (b: { identifier?: string; value?: number }) =>
          b.identifier &&
          b.identifier.toLowerCase() === String(campaignId).toLowerCase()
      )

      const aprValue =
        aprBreakdown && typeof aprBreakdown.value === 'number'
          ? aprBreakdown.value
          : undefined
      const aprBreakdownMatched = aprValue !== undefined

      logVaultAprDebug({
        stage: 'campaign_apr_match',
        vaultAddress,
        vaultName,
        poolType,
        opportunityIdentifier: opportunity.identifier,
        campaignId,
        rewardTokenAddress: campaign.rewardToken.address,
        rewardTokenSymbol: campaign.rewardToken.symbol,
        aprBreakdownMatched,
        aprValue,
        reason: aprBreakdownMatched
          ? 'campaign_apr_breakdown_found'
          : 'campaign_apr_breakdown_missing',
      })

      if (aprValue === undefined) {
        continue
      }

      const tokenMatches = targetRewardTokenAddress.some((addr) =>
        safeIsAddressEqual(campaign.rewardToken.address, addr)
      )

      logVaultAprDebug({
        stage: 'token_filter',
        vaultAddress,
        vaultName,
        poolType,
        opportunityIdentifier: opportunity.identifier,
        campaignId,
        rewardTokenAddress: campaign.rewardToken.address,
        rewardTokenSymbol: campaign.rewardToken.symbol,
        tokenMatched: tokenMatches,
        aprValue,
        reason: tokenMatches ? 'reward_token_allowed' : 'reward_token_filtered',
      })

      if (tokenMatches) {
        vaultAprValues.push({ apr: aprValue, campaign })
      }
    }
  }

  // Return all APR breakdowns for each matching campaign
  const tokenBreakdowns: YearnRewardCalculatorResult[] = vaultAprValues.map(
    ({ apr, campaign }) => ({
      vaultName,
      vaultAddress,
      poolType,
      breakdown: {
        apr,
        token: {
          address: campaign.rewardToken.address,
          symbol: campaign.rewardToken.symbol,
          decimals: campaign.rewardToken.decimals,
        },
        weight: 0,
      },
    })
  )

  const combined = combineTokenBreakdowns(tokenBreakdowns, 'vaultAddress')
  logVaultAprDebug({
    stage: 'result_summary',
    vaultAddress,
    vaultName,
    poolType,
    opportunityIdentifier: opportunity.identifier,
    campaignsTotal: opportunity.campaigns.length,
    aprBreakdownsTotal: aprBreakdowns.length,
    acceptedCampaigns: combined.length,
    reason:
      combined.length > 0
        ? 'apr_calculated'
        : 'no_matching_campaigns_after_filters',
  })

  if (combined.length === 0) {
    return zeroPlaceholderResult
  }

  return combined
}

/**
 * Combines an array of token breakdown objects by aggregating their APR values if they share the same identifying fields.
 * The identifying fields include the specified address key, pool type, token address, symbol, decimals, weight,
 * and (if present) pool address. Objects with matching keys will have their APR values summed.
 *
 * @template T - Type extending RewardCalculatorResult or YearnRewardCalculatorResult.
 * @param tokenBreakdowns - Array of token breakdown objects to combine.
 * @param addressKey - The key used to identify the address field ('strategyAddress' or 'vaultAddress').
 * @returns An array of combined token breakdown objects with aggregated APR values.
 */
function combineTokenBreakdowns<
  T extends RewardCalculatorResult | YearnRewardCalculatorResult
>(tokenBreakdowns: T[], addressKey: 'strategyAddress' | 'vaultAddress'): T[] {
  const combined: Record<string, T> = {}
  for (const item of tokenBreakdowns) {
    // Create a key from all fields except apr
    const key = [
      item[addressKey],
      item.poolType,
      item.breakdown.token.address,
      item.breakdown.token.symbol,
      item.breakdown.token.decimals,
      item.breakdown.weight,
      // If RewardCalculatorResult, add poolAddress
      'poolAddress' in item ? (item as RewardCalculatorResult).poolAddress : '',
    ].join('|')
    if (combined[key]) {
      combined[key].breakdown.apr += item.breakdown.apr
    } else {
      combined[key] = { ...item }
    }
  }
  return Object.values(combined)
}
