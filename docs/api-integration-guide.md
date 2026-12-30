# API Integration Guide (Start Here)

This is the primary reference for how this repository collects, filters, and serves APR data.

If you are debugging rewards, adding new vault types, or validating Merkl behavior, start here before reading individual source files.

## What This Service Does

At request time, the service:

1. Fetches Katana vaults from Kong.
2. Fetches live `ERC20LOGPROCESSOR` opportunities from Merkl (with campaigns).
3. Filters Merkl campaigns with a local blacklist.
4. Matches each vault to a Merkl opportunity.
5. Keeps only campaigns that:
   - have an APR breakdown entry, and
   - pay allowlisted KAT token addresses.
6. Aggregates APR and appends `apr.extra` fields.
7. Returns vault data from `GET /api/vaults`.

## Code Map

- API routes:
  - `src/app/api/vaults/route.ts`
  - `src/app/api/webhook/route.ts`
  - `src/app/api/health/route.ts`
- Orchestration and aggregation:
  - `src/app/services/dataCache.ts`
- External APIs:
  - `src/app/services/externalApis/yearnApi.ts`
  - `src/app/services/externalApis/merklApi.ts`
  - `src/app/services/externalApis/katanaPriceService.ts`
  - `src/app/services/externalApis/merklBlacklist.ts`
- APR matching logic:
  - `src/app/services/aprCalcs/yearnAprCalculator.ts`
  - `src/app/services/aprCalcs/utils.ts`
- Shared reward-token allowlist:
  - `src/app/services/katanaRewardTokens.ts`
- Legacy points logic:
  - `src/app/services/pointsCalcs/steerPointsCalculator.ts`

## External APIs Queried

### Kong (vault universe)

Base URL (default):

- `https://kong.yearn.fi/api/rest`

The legacy `https://kong.yearn.fi/api/rest` configuration is normalized to
`.farm`, including when supplied through `KONG_BASE_URI`. This avoids the
self-redirect loop observed on Worker-origin Kong requests. Custom API bases
are preserved. Fetch failures propagate to the route error handler instead of
being reported as an empty vault list.

Endpoints used by this repo:

- `GET /list/vaults/747474?origin=yearn`
- `GET /snapshot/747474/:address`

Filtering and mapping:

- Keeps list entries where `origin === "yearn"` and `inclusion.isKatana === true`.
- Hydrates each kept vault through the snapshot endpoint.
- Maps snapshot `composition[]` into the existing `strategies[]` shape used by APR and points calculators.

Example:

```bash
curl -sS 'https://kong.yearn.fi/api/rest/list/vaults/747474?origin=yearn'
curl -sS 'https://kong.yearn.fi/api/rest/snapshot/747474/0x80c34BD3A3569E126e7055831036aa7b212cB159'
```

### Merkl (opportunities and campaigns)

Base URL (default):

- `https://api.merkl.xyz`

Authentication:

- Set `MERKL_API_KEY` to send Merkl's required `X-API-Key` header on API calls.
- Leave it unset only for local unauthenticated testing. Merkl is rate-limiting unauthenticated API calls.

Fallback hosts used by app code when the primary Merkl host is the default domain and that request fails:

- `https://api.merkl.fr`
- `https://api-merkl.angle.money`

Docs:

- HTML docs: `https://api.merkl.xyz/docs#tag/opportunities`
- OpenAPI JSON: `https://api.merkl.xyz/docs/json`

Main endpoint used by this repo:

- `GET /v4/opportunities` (works with or without trailing slash)

Primary params used in app code:

- `status=LIVE`
- `chainId=747474`
- `type=ERC20LOGPROCESSOR`
- `campaigns=true`

Useful documented filters for debugging:

- `identifier=<vaultAddress>`
- `campaignId=<onchainCampaignId>`
- `tags=<tag>`
- `mainProtocolId=<protocolId>`

Examples:

```bash
# Core query used by this service
curl -sS -H "X-API-Key: $MERKL_API_KEY" 'https://api.merkl.xyz/v4/opportunities?chainId=747474&type=ERC20LOGPROCESSOR&status=LIVE&campaigns=true'

# Find one opportunity by identifier (vault address)
curl -sS -H "X-API-Key: $MERKL_API_KEY" 'https://api.merkl.xyz/v4/opportunities/?chainId=747474&type=ERC20LOGPROCESSOR&status=LIVE&campaigns=true&identifier=0x80c34BD3A3569E126e7055831036aa7b212cB159'

# Find opportunities containing a specific campaign
curl -sS -H "X-API-Key: $MERKL_API_KEY" 'https://api.merkl.xyz/v4/opportunities/?chainId=747474&type=ERC20LOGPROCESSOR&status=LIVE&campaigns=true&campaignId=0xc5a22d022154d5c64ff14b2f4071f134eb83cf159f9f846ad0ba0908a755e86d'
```

### KAT price resolution utility

When this repo needs a local KAT token price, it resolves prices in this order:

1. Yearn Price Service `GET /api/prices/spot`
2. CoinGecko by coin ID `katana-network-token`

Notes:

- Set the server-only `YEARN_PRICES_API_KEY` for the authenticated Price Service request; `YEARN_PRICES_BASE_URL` optionally overrides the default host `https://prices.yearn.dev`.
- The service requests KAT and its supported aliases in one spot-price batch and reads the USD quote from `coins[key].prices[0].price`.
- Price Service quotes are already human-readable USD numbers; no decimal scaling is applied.
- Wrapped KAT lookups include the canonical KAT address as a fallback; if the Price Service has no quote, CoinGecko is tried before the service returns `0`.
- KAT price lookups are cached in-process for 60 seconds, with request deduplication across concurrent callers.
- CoinGecko is queried when the Price Service has no usable quote or its request fails. Authentication and request failures are logged.
- If a refresh fails, the service can reuse a stale cached KAT price for up to 5 minutes to reduce pricing disruption and CoinGecko rate-limit risk.

## End-to-End Pipeline

### 1) Vault fetch

`YearnApiService.getVaults()` fetches the Katana vault list from Kong and hydrates each vault through Kong snapshots.

### 2) Merkl fetch

`MerklApiService.getErc20LogProcessorOpportunities()` fetches Merkl opportunities and campaign payloads.

When `MERKL_BASE_URI` is left at the default `https://api.merkl.xyz`, it falls back to `https://api.merkl.fr` and `https://api-merkl.angle.money` before giving up.

If `MERKL_BASE_URI` is overridden to a custom proxy, staging host, or local mock, the service stays on that host.

The Sushi, Morpho and ERC20 log processor requests select live opportunities.
Each page must contain an array or an object with an `opportunities` array.
When a response includes `total`, it must be a nonnegative integer and stay consistent across pages.
The service expects full pages until it receives the remaining records. Without a reported total, a short page ends the lookup.
A malformed or incomplete page invalidates all results from that host, even on HTTP 200. The next host starts at page zero.
After retries, failed strategy lookups return `null`. A valid empty array means the lookup succeeded.

### 3) Blacklist filter

`MerklApiService.filterCampaigns()` removes campaign IDs in:

- `src/app/services/externalApis/merklBlacklist.ts`

Current excluded IDs:

- `0x487022e5f413f60e3e6aa251712f9c2d6601f01d14b565e779a61b68c173bd6c`
- `0xc5a22d022154d5c64ff14b2f4071f134eb83cf159f9f846ad0ba0908a755e86d`

### 4) Opportunity selection per vault

`calculateYearnVaultRewardsAPR()` uses `findBestOpportunityByAddress()`:

- Match candidates where `identifier == vaultAddress` or starts with `vaultAddress`.
- Prefer exact identifier matches.
- Prefer opportunities with campaigns/APR breakdown data.

This avoids selecting suffix variants like `0x...JUMPER` when a better exact match exists.

### 5) Campaign/APR match

For each campaign in the chosen opportunity:

- Campaign must have a matching APR breakdown:
  - `campaign.campaignId` equals `aprRecord.breakdowns[].identifier`
- Campaign reward token must be allowlisted in `KATANA_REWARD_TOKEN_ADDRESSES`:
  - `0x6E9C1F88a960fE63387eb4b71BC525a9313d8461`
  - `0x3ba1fbC4c3aEA775d335b31fb53778f46FD3a330`
  - `0x7F1f4b4b29f5058fA32CC7a97141b8D7e5ABDC2d`
  - `0x0161A31702d6CF715aaa912d64c6A190FD0093aa` (legacy alias)

APR units:

- Merkl `breakdown.value` is a percent value (for example `0.56` means `0.56%`).
- Service converts to decimal by dividing by `100` before storing strategy-level `strategyRewardsAPR` values and vault-level Katana reward fields.

### 6) Final vault output shaping

Strategy debt comes from Kong's `currentDebt`, falling back to `totalDebt` when absent.
The API returns `details.totalDebt` as a decimal string in base units or `null` for missing or invalid debt.

- Confirmed zero debt clears an existing KAT rate by setting `strategyRewardsAPR` to `0` and `rewardToken` to `null`. The webhook sends an explicit `katRewardsAPR` zero to Kong. If there was no stored rate, the field stays `null` and the webhook omits it. Quick APYs labels the row “Unallocated” and displays a dash in the KAT column.
- Unknown debt preserves the stored KAT estimate, including `null` if unavailable. Neither a status label nor a rounded debt ratio proves zero debt.
- Morpho compounders remain eligible for independent yield estimates regardless of allocation. The webhook still emits their available `netAPR` and `netAPY` values.
- The vault forward estimate requires a known share for every strategy. If a share is unknown, `apr.forwardAPR.netAPR` stays `null` and the webhook omits the vault's `netAPR` and `netAPY`. A confirmed zero share contributes zero.

`DataCacheService.aggregateVaultResults()` sets:

- `strategies[].strategyRewardsAPR` for allocated Morpho and Steer strategies as raw strategy APR in decimal form
  - Check direct campaigns first. If none currently pays KAT, check the mapped pool or Morpho vault. An active direct KAT campaign with an explicit zero takes precedence over a positive pool rate.
  - Check all opportunities with the selected identifier. Count each campaign ID once, using its own APR breakdown. If duplicate records disagree about the rate or token, keep the stored estimate.
  - Publish zero when the required lookups succeed and no active KAT campaign remains. Ignore campaigns before their start or at or after their end. A numeric zero in a live breakdown is valid.
  - Keep Kong's last `katRewardsAPR` (or `null` if unavailable) when a live KAT campaign lacks a usable breakdown. Never sum an incomplete set of active KAT campaigns.
  - Check mappings per strategy. A zero address from a vault, Steer LP or pool lookup counts as an unavailable mapping. Morpho compounders need a vault mapping. Morpho strategies named `Lender Borrower` use direct rewards and have no vault mapping requirement. Steer strategies need a pool mapping and both Merkl requests to confirm zero.
  - A positive result from a successful source can still replace Kong's value if another source or mapping is unavailable.
- `strategies[].netAPR` from a successful live Morpho replacement when available, otherwise from Kong's on-chain oracle APR (including `0`); Kong `latestReportApr` is historical and is never exposed as a current strategy APR
- `strategies[].rewardToken` and `strategies[].underlyingContract` when the strategy pool/token could be resolved
- `apr.extra.katanaRewardsAPR` (legacy alias)
- `apr.extra.katanaAppRewardsAPR` from Yearn vault-level rewards
- `apr.extra.fixedRateKatanaRewards` (legacy compatibility field; fixed-rate KAT rewards have ended and this is always `0`)
- `apr.extra.katanaBonusAPY` (`0` post-TGE, kept for compatibility)
- `apr.extra.katanaNativeYield` (`vault.apr.netAPR`, mapped from Kong monthly net APY for response compatibility)
- `apr.extra.steerPointsPerDollar` (`0`; legacy field kept after the points program ended)

Weighting notes:

- Strategy entries expose raw APR so downstream consumers can see which rewards path is active per strategy.
- The top-level vault reward fields are unchanged by this strategy decoration and should continue matching the existing live service semantics.

Why calculators are split:

- `YearnAprCalculator` tracks rewards that make it all the way to the vault depositor level.
- `MorphoAprCalculator` and `SushiAprCalculator` track strategy-level rewards because those positions can earn both KAT and non-KAT incentives at the same time.
- The non-KAT rewards on Morpho/Sushi paths are intended to be auto-compounded inside the strategy, so they should stop at the strategy layer rather than being treated as a vault-level manual reward.
- KAT rewards on those same strategies are not auto-compounded there; they have to be manually forwarded through to vault depositors, which is why the strategy-level KAT view is useful even when the top-line vault reward fields stay on the existing Yearn-vault calculation path.
- Because of that split, `apr.extra.katanaAppRewardsAPR` will not necessarily equal the sum of `strategies[].strategyRewardsAPR` across the vault.

## Why a Vault Can Show `katanaAppRewardsAPR = 0`

Most common reasons:

1. No Merkl opportunity matches the vault address.
2. Opportunity exists but has no campaigns.
3. Campaigns exist but none match APR breakdown identifiers.
4. Matching campaigns exist but reward token is not allowlisted.
5. Matching campaign was removed by local blacklist.

Debug tool:

```bash
bun run test:vault-debug:live -- --vault <0xVaultAddress>
```

Related doc:

- `docs/vault-apr-debug.md`

## Live Example Snapshots

These were sampled from live upstream APIs on **March 9, 2026 (America/New_York)** and can change over time.

### 1) Kong vault snapshot sample (USDC yVault)

Query:

```bash
curl -sS 'https://kong.yearn.fi/api/rest/snapshot/747474/0x80c34BD3A3569E126e7055831036aa7b212cB159'
```

Snippet:

```json
{
  "address": "0x80c34BD3A3569E126e7055831036aa7b212cB159",
  "symbol": "yvvbUSDC",
  "name": "USDC yVault",
  "netAPR": 0.03392437419763983,
  "strategiesCount": 6
}
```

### 2) Merkl by identifier (USDC yVault)

Query:

```bash
curl -sS -H "X-API-Key: $MERKL_API_KEY" 'https://api.merkl.xyz/v4/opportunities/?chainId=747474&type=ERC20LOGPROCESSOR&status=LIVE&campaigns=true&identifier=0x80c34BD3A3569E126e7055831036aa7b212cB159'
```

Snippet:

```json
{
  "identifier": "0x80c34BD3A3569E126e7055831036aa7b212cB159",
  "tags": ["yearn"],
  "protocol": "yearn",
  "campaignCount": 197,
  "aprBreakdowns": [
    { "id": "1741685296625366069", "val": 0.2235032230390019 },
    { "id": "3105973045068130992", "val": 0.03591900439958706 },
    { "id": "367677271763782079", "val": 0.3066217926257951 }
  ],
  "apr": 0.5660440200643841
}
```

### 3) Merkl by identifier (Morpho-tagged `0x78EC...`)

Query:

```bash
curl -sS -H "X-API-Key: $MERKL_API_KEY" 'https://api.merkl.xyz/v4/opportunities/?chainId=747474&type=ERC20LOGPROCESSOR&status=LIVE&campaigns=true&identifier=0x78EC25FBa1bAf6b7dc097Ebb8115A390A2a4Ee12'
```

Snippet:

```json
{
  "identifier": "0x78EC25FBa1bAf6b7dc097Ebb8115A390A2a4Ee12",
  "name": "Hold ysvbUSDC",
  "tags": ["morpho"],
  "protocol": null,
  "campaignCount": 12,
  "aprBreakdowns": [
    { "id": "5698558020446595008", "val": 0.7495762369774704 }
  ],
  "firstRewardToken": {
    "address": "0x3ba1fbC4c3aEA775d335b31fb53778f46FD3a330",
    "symbol": "KAT"
  },
  "apr": 0.7495762369774704
}
```

### 4) Merkl by campaignId (AUSD blacklisted campaign)

Query:

```bash
curl -sS -H "X-API-Key: $MERKL_API_KEY" 'https://api.merkl.xyz/v4/opportunities/?chainId=747474&type=ERC20LOGPROCESSOR&status=LIVE&campaigns=true&campaignId=0xc5a22d022154d5c64ff14b2f4071f134eb83cf159f9f846ad0ba0908a755e86d'
```

Snippet:

```json
{
  "identifier": "0x93Fec6639717b6215A48E5a72a162C50DCC40d68",
  "name": "Deposit AUSD in AUSD yVault",
  "tags": ["sushiswap"],
  "aprBreakdownIds": [
    "0xc5a22d022154d5c64ff14b2f4071f134eb83cf159f9f846ad0ba0908a755e86d"
  ],
  "matchingCampaign": {
    "campaignId": "0xc5a22d022154d5c64ff14b2f4071f134eb83cf159f9f846ad0ba0908a755e86d",
    "rewardToken": {
      "address": "0x7F1f4b4b29f5058fA32CC7a97141b8D7e5ABDC2d",
      "symbol": "KAT"
    },
    "dailyRewards": 577.3809523809524,
    "apr": 22.05570796360016
  }
}
```

### 5) Service output shape (post-TGE computed extras)

From `DataCacheService.generateVaultAPRData()`:

Notes:

- `katanaAppRewardsAPR` continues to come from Yearn vault-level Merkl APR breakdowns.
- `fixedRateKatanaRewards` is kept as a legacy compatibility field, but fixed-rate KAT rewards have ended and the service now returns `0`.
- `katanaBonusAPY` remains `0`.
- `steerPointsPerDollar` is kept as a legacy compatibility field, but the Steer points program has ended and the service now returns `0`.

```json
[
  {
    "address": "0x80c34BD3A3569E126e7055831036aa7b212cB159",
    "symbol": "yvvbUSDC",
    "name": "USDC yVault",
    "katanaAppRewardsAPR": 0.005709245156139802,
    "fixedRateKatanaRewards": 0,
    "katanaBonusAPY": 0,
    "katanaNativeYield": 0.03392437419763983,
    "steerPointsPerDollar": 0
  },
  {
    "address": "0x93Fec6639717b6215A48E5a72a162C50DCC40d68",
    "symbol": "AUSD",
    "name": "AUSD yVault",
    "katanaAppRewardsAPR": 0,
    "fixedRateKatanaRewards": 0,
    "katanaBonusAPY": 0,
    "katanaNativeYield": 0.11184248250750017,
    "steerPointsPerDollar": 0
  },
  {
    "address": "0xAa0362eCC584B985056E47812931270b99C91f9d",
    "symbol": "yvvbWBTC",
    "name": "WBTC yVault",
    "katanaAppRewardsAPR": 0,
    "fixedRateKatanaRewards": 0,
    "katanaBonusAPY": 0,
    "katanaNativeYield": 0.0006326777539145123,
    "steerPointsPerDollar": 0
  }
]
```

## Repository API Endpoints

### `GET /api/vaults`

- Regenerates vault APR data on each request.
- Response is keyed by vault address.
- Headers:
  - `Access-Control-Allow-Origin: *`
  - `Cache-Control: public, max-age=0, s-maxage=60, stale-while-revalidate=60`

### `POST /api/webhook`

- Verifies `kong-signature` HMAC (`KONG_WEBHOOK_SECRET`).
- Accepts webhook body containing vault addresses.
- Emits one row per requested vault per component:
  - `katanaAppRewardsAPR`
  - `fixedRateKatanaRewards`
  - `katanaBonusAPY`
  - `katanaNativeYield`
  - `steerPointsPerDollar` (legacy, always `0`)
- Also emits strategy-addressed `katRewardsAPR` rows for strategies where `strategyRewardsAPR` is present, reusing the incoming estimated-APR label so Kong can hydrate them onto vault composition entries.

### `GET /api/health`

- Returns:

```json
{ "status": "ok", "timestamp": "<iso8601>" }
```

## Quick Troubleshooting Playbook

When a vault looks wrong:

1. Confirm vault exists in Kong list output and its snapshot endpoint returns strategy composition.
2. Query Merkl by `identifier=<vaultAddress>`.
3. Check `aprRecord.breakdowns[].identifier`.
4. Verify matching `campaigns[].campaignId` still exists after blacklist.
5. Verify reward token is in `KATANA_REWARD_TOKEN_ADDRESSES`.
6. If multiple opportunities share an address prefix, ensure exact identifier match is chosen.
7. Run the live debug script:
   - `bun run test:vault-debug:live -- --vault <address>`
