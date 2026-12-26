import {githubPages} from './github-routes'
jest.mock('../mount', () => ({}))
const original = global.fetch
afterEach(() => {
  global.fetch = original
})
test.each([0, 99, 100, 101, 201])('paginates %i GitHub repositories', async n => {
  const repos = Array.from({length: n}, (_, id) => ({id}))
  global.fetch = jest.fn(async (url: string) => {
    const start = (Number(new URL(url).searchParams.get('page')) - 1) * 100
    return {ok: true, json: async () => ({repositories: repos.slice(start, start + 100)})}
  }) as any
  expect(await githubPages('test', 'user/installations/1/repositories', 'repositories')).toEqual(repos)
  expect(global.fetch).toHaveBeenCalledTimes(Math.floor(n / 100) + 1)
})
test.each([401, 403, 429, 503])('does not treat HTTP %i as empty', async status => {
  global.fetch = jest.fn(async () => ({ok: false, status})) as any
  await expect(githubPages('test', 'user/repos')).rejects.toMatchObject({status})
})
