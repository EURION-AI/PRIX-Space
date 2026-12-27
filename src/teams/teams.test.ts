import {
  generateInvitationToken,
  hasOrgPermission,
  hashInvitationToken,
  resolveEffectiveRules
} from './rbac'

describe('Phase 6 — Team Expansion & RBAC', () => {
  test('enforces role permission matrix strictly', () => {
    expect(hasOrgPermission('owner', 'org:delete')).toBe(true)
    expect(hasOrgPermission('admin', 'org:delete')).toBe(false)
    expect(hasOrgPermission('admin', 'members:invite')).toBe(true)
    expect(hasOrgPermission('maintainer', 'standards:write')).toBe(true)
    expect(hasOrgPermission('developer', 'standards:write')).toBe(false)
    expect(hasOrgPermission('developer', 'repos:run_commands')).toBe(true)
    expect(hasOrgPermission('viewer', 'repos:run_commands')).toBe(false)
    expect(hasOrgPermission('billing_admin', 'billing:manage')).toBe(true)
    expect(hasOrgPermission('billing_admin', 'repos:configure')).toBe(false)
  })

  test('resolves policy precedence: org > repo > .prix.yml > user preferences', () => {
    const resolved = resolveEffectiveRules({
      orgStandards: ['Use pnpm', 'All billing writes need transactions'],
      repoMemories: ['use pnpm', 'Prefer Vitest for unit tests'],
      prixConfigRules: ['Avoid default exports'],
      userPreferences: ['Prefer Vitest for unit tests', 'Keep functions short']
    })
    expect(resolved[0]).toEqual({source: 'org', rule: 'Use pnpm'})
    expect(resolved.filter(r => r.rule.toLowerCase() === 'use pnpm').length).toBe(1)
    expect(resolved.find(r => r.rule === 'Prefer Vitest for unit tests')?.source).toBe('repo')
    expect(resolved.find(r => r.rule === 'Avoid default exports')?.source).toBe('config')
    expect(resolved.find(r => r.rule === 'Keep functions short')?.source).toBe('user')
  })

  test('hashes invitation tokens deterministically without storing raw secrets', () => {
    const {raw, hash} = generateInvitationToken()
    expect(raw.length).toBeGreaterThanOrEqual(24)
    expect(hash).toBe(hashInvitationToken(raw))
    expect(hash).not.toBe(raw)
  })
})
