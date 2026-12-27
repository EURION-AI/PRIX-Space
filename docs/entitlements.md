# PRIX Entitlements & Plan Baseline

Centralized in `src/entitlements.ts` and exposed sanitized via `GET/POST /api/entitlements` (internal AI USD caps, ratios, and model names are stripped).

| Plan | Monthly Baseline | Daily Limit | Fixes / Merge / Test | Plans | Repos | Private Repos |
| --- | --- | --- | --- | --- | --- | --- |
| Free | 15 reviews | 5/day | 3 shared/mo | 3/mo | First 5 selected public | No |
| Starter | 400 combined reviews + fixes | — | Shared | 50/mo | Public | No |
| Pro | 1,000 combined ops | — | Shared | Shared | Personal public & private | Yes |
| Pro+ | 1,500 combined ops | — | Shared | Shared | Personal public & private | Yes |
| Team | 3,000 combined ops | — | Shared | Shared | Public & private + Orgs | Yes |

Note: Proposed credit weights in `PRIX-product-roadmap.md §8` remain planning references and are NOT active production billing policy.
