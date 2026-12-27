# Phase 3 — Repository Intelligence

## Overview

Phase 3 adds revision-pinned repository indexing, health audits, tenant-isolated persistent memory, scoped repository Q&A/chat, automatic documentation proposals, and single-comment PR walkthroughs.

## Commands

| Command | Purpose | Entitlement |
| --- | --- | --- |
| `!prix audit [--performance\|--dependencies\|--database\|--architecture]` | Run deterministic repo health audit with stable finding keys & delta tracking | Starter+ |
| `!prix remember <rule>` | Propose (or auto-approve for admin/maintain) a repo-scoped convention rule | Pro+ |
| `!prix ask <question>` | Ask grounded repo questions with file/line citations, Evidence vs. Inference, Mermaid | All plans |
| `!prix docs [--readme\|--api\|--architecture\|--changelog]` | Generate docs gap analysis or managed-section previews (draft PR requires approval) | All plans |

## Security & Isolation

- Every table added in `20261227120000_phase3_repository_intelligence.sql` has RLS enabled, revokes `PUBLIC`/`anon`/`authenticated`, and grants access only to `service_role`.
- No raw source code is stored in `repo_index_entries`; only structural metadata and blob hashes are persisted.
- Memory rules reject prompt-injection phrasing and detected secrets, require explicit approval for non-admins, and are strictly scoped to `(installation_id, repository_id)`.
- Every dashboard API route verifies signed sessions, active installation ownership, selected repository eligibility, and plan capabilities via `/api/intelligence/*`.

## API Routes & Dashboard

- `GET/POST /api/entitlements` — sanitized capabilities & usage summary (no internal USD caps or model IDs).
- `POST /api/intelligence/index` — status & incremental blob-cached refresh.
- `POST /api/intelligence/audits` — list, get, run, cancel, download `.md`, compare, schedule, update-finding, create-issue (requires explicit approval + deduplicated by `finding_key`).
- `POST /api/intelligence/memory` — list, propose, approve, reject, edit, disable, delete, export JSON.
- `POST /api/intelligence/chat` — list-conversations, history, ask, delete-conversation (strictly repo-scoped).
- `POST /api/intelligence/docs` — list, generate preview, propose draft PR (explicit approval + base SHA revalidation).
- Dashboard UI: `src/components/dashboard/RepoIntelligence.tsx`.
