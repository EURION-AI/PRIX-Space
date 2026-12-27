import {parseDocument, stringify} from 'yaml'
import {z} from 'zod'
import {minimatch} from 'minimatch'

const schema = z.strictObject({
  language: z
    .string()
    .regex(/^[a-z]{2,3}(-[A-Za-z]{2,8})?$/)
    .default('en-US'),
  review: z
    .strictObject({
      enabled: z.boolean().default(true),
      severity: z
        .enum(['info', 'low', 'medium', 'high', 'critical'])
        .default('info'),
      auto_review: z.boolean().default(true),
      review_drafts: z.boolean().default(false)
    })
    .prefault({}),
  features: z
    .strictObject({
      test_generation: z.boolean().default(true),
      ci_analysis: z.boolean().default(true),
      merge_resolution: z.boolean().default(true)
    })
    .prefault({}),
  verification: z
    .strictObject({
      enabled: z.boolean().default(true),
      runner: z
        .enum(['auto', 'node', 'jest', 'vitest', 'pytest'])
        .default('auto'),
      build: z.boolean().default(false),
      coverage: z.boolean().default(false),
      maintainability_check: z.string().trim().min(1).max(100).optional(),
      documentation_check: z.string().trim().min(1).max(100).optional(),
      required_checks: z
        .array(z.string().trim().min(1).max(100))
        .max(20)
        .default([])
    })
    .prefault({}),
  ignore: z
    .array(
      z
        .string()
        .min(1)
        .max(160)
        .regex(/^[\w./*? -]+$/)
        .refine(
          s =>
            !s.startsWith('/') && !s.includes('..') && s.split('**').length <= 4
        )
    )
    .max(40)
    .default([]),
  rules: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(240)
        .regex(/^[^\r\n\0]+$/)
    )
    .max(12)
    .default([]),
  suppressions: z
    .array(
      z.strictObject({
        id: z.string().regex(/^[a-f0-9]{24}$/),
        path: z.string().min(1).max(300),
        reason: z.string().trim().min(1).max(240),
        until: z.iso.date().optional()
      })
    )
    .max(40)
    .default([]),
  automation: z
    .strictObject({
      auto_fix: z.literal(false).default(false),
      auto_merge: z.literal(false).default(false)
    })
    .prefault({})
})
export type PrixConfig = z.infer<typeof schema>
export const template = stringify(schema.parse({}))
export class ConfigError extends Error {}
export function parseConfig(text: string): PrixConfig {
  if (Buffer.byteLength(text) > 16384)
    throw new ConfigError('Maximum .prix.yml size is 16 KiB.')
  try {
    const doc = parseDocument(text, {
      schema: 'core',
      uniqueKeys: true,
      strict: true
    })
    if (doc.errors.length || doc.warnings.length) throw Error()
    const result = schema.safeParse(
      doc.contents === null ? {} : doc.toJS({maxAliasCount: 0})
    )
    if (!result.success) {
      const err = result.error.issues[0]
      const path = [
        ...err.path,
        ...(err.code === 'unrecognized_keys' ? err.keys : [])
      ]
        .join('.')
        .replace(/[^\w.-]/g, '')
        .slice(0, 80)
      throw new ConfigError(
        'Invalid or unknown setting in .prix.yml' +
          (path ? ' at ' + path : '') +
          '.'
      )
    }
    return result.data
  } catch (e) {
    if (e instanceof ConfigError) throw e
    throw new ConfigError(
      'Invalid YAML. Check indentation, duplicate keys, aliases and tags.'
    )
  }
}
export const ignored = (config: PrixConfig, path: string) =>
  config.ignore.some(p =>
    minimatch(path, p, {dot: true, nobrace: true, noext: true, nonegate: true})
  )
export function meetsSeverity(config: PrixConfig, severity?: string) {
  const rank: Record<string, number> = {
    info: 0,
    minor: 1,
    low: 1,
    medium: 2,
    major: 2,
    high: 2,
    critical: 3
  }
  return (rank[severity ?? 'minor'] ?? 1) >= rank[config.review.severity]
}

export type Repo = {owner: string; repo: string}
export async function readConfig(api: any, repo: Repo, sha: string) {
  const source = await configSource(api, repo, sha)
  return {...source, config: parseConfig(source.text)}
}
export async function configSource(api: any, repo: Repo, sha: string) {
  // A contents lookup can follow a symlink or hide a permission error as 404.
  const {data} = await api.git.getTree({...repo, tree_sha: sha})
  if (data.truncated)
    throw new ConfigError('Cannot inspect the complete root tree.')
  const entry = data.tree.find(
    (item: {path: string}) => item.path === '.prix.yml'
  )
  if (!entry) return {text: template, exists: false}
  if (!['100644', '100755'].includes(entry.mode) || entry.size > 16384)
    throw new ConfigError('Use a regular .prix.yml file up to 16 KiB.')
  const blob = await api.git.getBlob({...repo, file_sha: entry.sha})
  if (blob.data.encoding !== 'base64')
    throw Error('Unsupported config encoding')
  const text = Buffer.from(blob.data.content, 'base64').toString('utf8')
  return {text, exists: true}
}
export function allowReview(
  config: PrixConfig,
  manual: boolean,
  draft: boolean
) {
  return (
    config.review.enabled &&
    (manual || config.review.auto_review) &&
    (!draft || config.review.review_drafts)
  )
}
