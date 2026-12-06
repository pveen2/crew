# Connections (`@crew/kit`)

Ready-made connections an agent uses from a one-line file in its
`connections/` folder, so a connection's allow-list cannot drift between
agents. Every one runs as a local MCP server.

## Shopify (`@crew/kit/shopify`)

```ts
// agent/subagents/store-manager/connections/shopify.ts
import { shopifyConnection } from '@crew/kit/shopify';
export default shopifyConnection({ store });
```

- Uses the Shopify CLI's stored authentication. Sign in from the app's
  **Settings → Connections**, or on a server with `shopify store auth --store
  <store> --scopes <scopes>`; the scope list is `authScopes` in
  `packages/kit/src/shopify/cli.ts`. Run it again when it expires.
- The team's store is `shopify.store` in `crew.config.ts`; `SHOPIFY_STORE` in
  the conductor environment overrides it (authenticate for that store with the
  same scopes). `pnpm crew doctor` checks the team's store.
- **Reads**: the MCP server parses every query with GraphQL's own parser and
  refuses anything that is not a pure query, and the Shopify CLI itself refuses
  mutations without `--allow-mutations` (not passed there).
- **Changes**: only the store manager's `shopify_mutate` tool passes
  `--allow-mutations`, and every call waits for the owner's approval first. The
  stored authentication has write access to the whole store (products, orders,
  customers, markets, shipping, discounts, themes, content and more;
  `writeScopes` in `packages/kit/src/shopify/cli.ts`), so that approval is the
  only gate on changes (until the owner chooses **Always allow in this
  thread** on its card).

## Browser (`@crew/kit/browser`)

A headless browser through `agent-browser`, only for agents without store or
customer data. Its allow-list leaves out JavaScript eval, saved logins and
profiles, uploads and network tools; `guard.ts` hides those from the agent and
refuses them. Screenshots come back inline, and are saved only with
`keep: true`, under a name the guard picks; page text comes back in boundary
markers and capped in size. agent-browser's own action policy is not relied
on: it did not block eval when tested (v0.43.0).

## X search

Grok agents with web access can search X (`x_search`) natively. The web
researcher's `x_search` tool runs Grok once per question with only that tool
allowed; Grok sees the question and nothing else.

## Studio (`@crew/kit/studio`)

`studioUploadTool` puts a file from an agent's `drafts/` or the owner's
`attachments/` into Studio: images, short videos, PDFs and self-contained HTML,
up to 8 MB, each with a public link. Uploading needs no approval, so the link
is public as soon as the agent uploads. Studio generations wait for approval
every time (`alwaysAsk`), even after approving all in the thread, until the
owner chooses **Always allow in this thread** on a generation's own card.

## Create: image and video generation (`@crew/kit/media`)

The app's **Create** tab makes images with Google's and OpenAI's image models,
and short videos from an image with Google's `gemini-omni`. The conductor makes
them, keeps them in `~/.crew/media`, and on a team server everyone sees them.
Images can be pinned to boards. A board's chat has a **Generate** mode that
uses the picked pins as references, and its results land on the board.

Set the keys in the conductor's environment (`.env.local` on a server, `env`
in `~/.crew/app.json` on a Mac; agents cannot read that file). Agents do not get
them, unless a team's own tool names one in its `env`:

- `GEMINI_API_KEY`: the Google image models and video.
- `OPENAI_API_KEY`: the OpenAI image models.
- `CREW_MEDIA_FAKE=1`: made-up images, with no API calls and nothing spent
  (for local checks and screenshots).

Without a key, Create says it is not set up. Images being made when the
conductor restarts are marked failed rather than made again.

## Meta ads (`@crew/kit/meta`)

- Forwards to Meta's hosted Ads MCP server (`https://mcp.facebook.com/ads`)
  with `META_ACCESS_TOKEN`, and offers only the reading tools in
  `META_READ_TOOLS` (`packages/kit/src/meta/tools.ts`).
- It is lazy: the agent looks tools up with `<name>_find` (which also shows the
  change tools' schemas, marked as changes) and reads with `<name>_call`.
- Every change goes through `meta_ads_change`, which waits for approval every
  time, even after approving all in the thread (only **Always allow in this
  thread** on its own card lets the rest through), and only for the tools in
  `META_WRITE_TOOLS`; new campaigns, ad sets and ads start paused. The card's
  title is the agent's summary, marked "Spends money" when the change activates
  something, boosts a post, or sets a budget, spend cap or bid
  (`metaChangeSpends`).
- Images and videos go to Meta by public URL (`ads_creative_upload_media`), for
  example a Studio link.
- Uploading customer lists to custom audiences is not offered at all. A tool
  Meta adds later is in neither list.
- Each agent names its ad accounts (`adAccounts`: a list, or `fromEnv('NAME')`
  for a comma-separated list in the Crew environment); `guard.ts` refuses any
  call for another account, or that names another account or business the
  token can see, and lists only the agent's own accounts. Ids of objects inside
  an account are not checked.
- Takes a user token or an Employee-role system user token (not Admin-role)
  with `ads_mcp_management` and `ads_read`, plus `ads_management` for changes.

## DataForSEO (`@crew/kit/dataforseo`)

Ten reading tools over DataForSEO's live API: Google results, keyword volumes
and ideas, a domain's rankings and competitors, on-page checks; and GEO:
mentions and citations in AI answers, AI search volume, live LLM answers.
Signed in with `DATAFORSEO_LOGIN` and `DATAFORSEO_PASSWORD`. Every call costs
cents, so one agent session may spend at most `maxCostPerSession` (USD, default
2, kept across the session's turns); a call that would go over it is refused.

## Google Search Console (`@crew/kit/search-console`)

```ts
searchConsoleConnection({ site: 'sc-domain:example.com' }) // or 'https://example.com/'
```

Three reading tools for that one property:

- `gsc_search_analytics`: clicks, impressions, CTR and position by query, page,
  country, device, date or search appearance.
- `gsc_inspect_url`: index status and canonicals of a page of the property.
- `gsc_sitemaps`.

Signed in as a Google Cloud service account with `GOOGLE_SEARCH_CONSOLE_KEY`
(its JSON key, or base64 of it; the setup steps are in `.env.example`), scope
`webmasters.readonly`, the access token kept in memory only. The service
account must be a user of the property in Search Console; it sees nothing else.

## Google Analytics 4 (`@crew/kit/ga4`)

```ts
ga4Connection({ propertyId: '123456789' }) // numeric Property ID, not G-...
```

Three reading tools for that one property:

- `ga4_run_report`: traffic, page paths, landing pages, UTMs/channels,
  engagement time, bounce/engagement rate, `scroll` events and custom CTA/click
  events, with dimension and metric filters.
- `ga4_run_realtime_report`: live activity and events from the last 30 minutes.
- `ga4_get_metadata`: standard and custom dimensions and metrics configured on
  the property (`customEvent:*`, `customUser:*`, `customItem:*`).

Signed in as a Google Cloud service account with `GOOGLE_ANALYTICS_KEY` (its
JSON key, or base64 of it; setup steps are in `.env.example`), scope
`analytics.readonly`, the access token kept in memory only. Pass
`keyEnv: 'GOOGLE_SEARCH_CONSOLE_KEY'` to reuse the same service account key as
Search Console. The service account must be added to the property in Google
Analytics with role **Viewer**; it sees nothing else.
