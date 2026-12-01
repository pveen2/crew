import { defineAgent } from '@crew/sdk/define';

export default defineAgent({
  label: 'Web researcher',
  description: 'Researches the public web and X (prices, competitors, rules, ads, posts) and returns a sourced report, with kept images when asked; has no store data.',
  model: 'claude-code/sonnet@high',
  permissions: 'read-only',
  // It has a connection (the browser) but no store or customer data, so it keeps web search and fetch.
  webAccess: true,
});
