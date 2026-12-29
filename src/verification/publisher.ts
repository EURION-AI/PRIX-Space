import {createHash} from 'node:crypto'
import {Denied} from './queue'

export function isAllowedDraftPath(
  path: string,
  kind: 'tests' | 'ci' | 'verify-setup'
): boolean {
  if (!path || path.includes('..') || path.includes('//')) return false
  if (kind === 'verify-setup' && path === '.github/workflows/prix-verify.yml') {
    return true
  }
  return /^[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,179}$/.test(path)
}

export async function draft(
  api: any,
  repo: {owner: string; repo: string},
  pr: any,
  path: string,
  content: string,
  kind: 'tests' | 'ci' | 'verify-setup',
  body: string,
  recheck: () => Promise<void>
) {
  if (!pr.head.repo || pr.head.repo.id !== pr.base.repo.id)
    throw new Denied(
      'Draft publication is limited to same-repository pull requests.'
    )
  if (
    !isAllowedDraftPath(path, kind) ||
    !content ||
    Buffer.byteLength(content) > 100000
  )
    throw new Denied('Unsupported draft file.')
  const base = pr.head.ref
  const parent = pr.head.sha
  const branch =
    'prix/' +
    kind +
    '-' +
    pr.number +
    '-' +
    createHash('sha256')
      .update(JSON.stringify([parent, path, content]))
      .digest('hex')
      .slice(0, 16)
  const {data: commit} = await api.git.getCommit({...repo, commit_sha: parent})
  const {data: tree} = await api.git.createTree({
    ...repo,
    base_tree: commit.tree.sha,
    tree: [{path, mode: '100644', type: 'blob', content}]
  })
  const {data: next} = await api.git.createCommit({
    ...repo,
    tree: tree.sha,
    parents: [parent],
    message: 'PRIX ' + kind + ' for #' + pr.number
  })
  await recheck()
  try {
    await api.git.createRef({
      ...repo,
      ref: 'refs/heads/' + branch,
      sha: next.sha
    })
  } catch (e: any) {
    const msg = String(e?.message || '')
    const isPermissionOrWorkflowError =
      /workflow|permission|integration|not accessible|refusing/i.test(msg)
    if (e?.status !== 422 || isPermissionOrWorkflowError) throw e
  }
  const {data: ref} = await api.git.getRef({...repo, ref: 'heads/' + branch})
  const {data: actual} = await api.git.getCommit({
    ...repo,
    commit_sha: ref.object.sha
  })
  if (
    actual.tree.sha !== tree.sha ||
    actual.parents.length !== 1 ||
    actual.parents[0].sha !== parent
  )
    throw new Denied('The draft branch changed. No branch was overwritten.')
  const find = async () =>
    (
      await api.pulls.list({
        ...repo,
        state: 'open',
        base,
        head: repo.owner + ':' + branch
      })
    ).data[0]?.html_url
  const existing = await find()
  if (existing) return existing
  await recheck()
  try {
    return (
      await api.pulls.create({
        ...repo,
        head: branch,
        base,
        draft: true,
        title: 'PRIX ' + kind + ' for #' + pr.number,
        body
      })
    ).data.html_url
  } catch (e) {
    const url = await find()
    if (url) return url
    throw e
  }
}
