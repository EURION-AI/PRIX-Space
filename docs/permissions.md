# PRIX Permission Matrix

| Permission | Owner | Admin | Maintainer | Developer | Viewer | Billing Admin |
| --- | :---: | :---: | :---: | :---: | :---: | :---: |
| `org:read` | Yes | Yes | Yes | Yes | Yes | Yes |
| `org:delete` | Yes | — | — | — | — | — |
| `org:transfer_ownership` | Yes | — | — | — | — | — |
| `members:invite` | Yes | Yes | — | — | — | — |
| `members:remove` | Yes | Yes | — | — | — | — |
| `members:change_role` | Yes | Yes | — | — | — | — |
| `billing:manage` | Yes | — | — | — | — | Yes |
| `billing:view` | Yes | Yes | — | — | — | Yes |
| `standards:write` | Yes | Yes | Yes | — | — | — |
| `standards:read` | Yes | Yes | Yes | Yes | Yes | — |
| `repos:configure` | Yes | Yes | Yes | — | — | — |
| `repos:run_commands` | Yes | Yes | Yes | Yes | — | — |
| `analytics:view` | Yes | Yes | Yes | — | Yes | Yes |

Enforced server-side in `src/teams/rbac.ts` and `src/teams/routes.ts`. The last active `owner` cannot be removed or demoted.
