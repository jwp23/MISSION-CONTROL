# Prompts Over 100,000 Tokens Are Priced at the Tier Rates

**Date:** 2026-12-30
**Status:** Accepted

## Decision

A pricing snapshot keeps LiteLLM's `*_above_100k_tokens` rates as
`above100k`. A message whose prompt (input + cache read + cache write tokens)
exceeds 100,000 bills every token, output included, at those rates. One-hour
cache writes stay at twice the applicable input rate.

Snapshots recorded without `above100k` borrow it at lookup time from a later
snapshot with the same four base rates. `pricing-history.json` is not rewritten.

## Rationale

- Anthropic's pricing page defines prompt length as all input tokens,
  cache reads and writes included, priced per request.
- The tier predates its capture here, so leaving old snapshots untiered would
  keep past messages undercounted. Requiring equal base rates stops a tier
  from leaking back across a price change.
