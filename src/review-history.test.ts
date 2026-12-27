import {Commenter} from './commenter'
import {als} from './context'
import {COMMIT_ID_START_TAG, COMMIT_ID_END_TAG} from './templates'

test('uses only committed PRIX review markers across pages and matches exact SHAs', async () => {
  const sha = 'abcdef0123456789'
  const review = {
    user: {
      type: 'Bot',
      login: (process.env.GITHUB_APP_NAME || 'prix-ai-automation') + '[bot]'
    },
    state: 'COMMENTED',
    commit_id: sha,
    body: COMMIT_ID_START_TAG + sha + COMMIT_ID_END_TAG
  }
  const listReviews = jest.fn(async ({page}) => ({
    data:
      page === 1
        ? Array(100).fill({...review, user: {type: 'Bot', login: 'other[bot]'}})
        : [
            review,
            {...review, state: 'PENDING'},
            {...review, commit_id: 'abcdef0123456788'}
          ]
  }))
  await als.run(
    {
      probotContext: {},
      repo: {owner: 'a', repo: 'b'},
      octokit: {pulls: {listReviews}}
    },
    async () => {
      const commenter = new Commenter()
      expect(await commenter.priorReviews(7)).toEqual([sha])
      expect(await commenter.hasReviewedCommit(7, 'abcdef0123456788')).toBe(
        false
      )
      expect(await commenter.hasReviewedCommit(7, sha)).toBe(true)
    }
  )
})
