import {
  DESCRIPTION_END_TAG,
  DESCRIPTION_START_TAG,
  RAW_SUMMARY_END_TAG,
  RAW_SUMMARY_START_TAG,
  SHORT_SUMMARY_END_TAG,
  SHORT_SUMMARY_START_TAG,
  COMMIT_ID_START_TAG,
  COMMIT_ID_END_TAG,
  IN_PROGRESS_START_TAG,
  IN_PROGRESS_END_TAG
} from '../templates'

export const sanitizeText = (str: string): string => {
  if (!str) return ''
  return str
    .replace(/[\x00-\x08\x0B-\x0C\x0E-\x1F\x7F-\x9F]/g, '')
    .replace(/\uFFFD/g, '⚠️')
}

export function getContentWithinTags(
  content: string,
  startTag: string,
  endTag: string
): string {
  const start = content.indexOf(startTag)
  const end = content.indexOf(endTag)
  if (start >= 0 && end >= 0) {
    return content.slice(start + startTag.length, end)
  }
  return ''
}

export function removeContentWithinTags(
  content: string,
  startTag: string,
  endTag: string
): string {
  const start = content.indexOf(startTag)
  const end = content.lastIndexOf(endTag)
  if (start >= 0 && end >= 0) {
    return content.slice(0, start) + content.slice(end + endTag.length)
  }
  return content
}

export function getRawSummary(summary: string): string {
  return getContentWithinTags(
    summary,
    RAW_SUMMARY_START_TAG,
    RAW_SUMMARY_END_TAG
  )
}

export function getShortSummary(summary: string): string {
  return getContentWithinTags(
    summary,
    SHORT_SUMMARY_START_TAG,
    SHORT_SUMMARY_END_TAG
  )
}

export function getDescription(description: string): string {
  return removeContentWithinTags(
    description,
    DESCRIPTION_START_TAG,
    DESCRIPTION_END_TAG
  )
}

export function getReleaseNotes(description: string): string {
  const releaseNotes = getContentWithinTags(
    description,
    DESCRIPTION_START_TAG,
    DESCRIPTION_END_TAG
  )
  return releaseNotes.replace(/(^|\n)> .*/g, '')
}

export function getReviewedCommitIds(commentBody: string): string[] {
  const start = commentBody.indexOf(COMMIT_ID_START_TAG)
  const end = commentBody.indexOf(COMMIT_ID_END_TAG)
  if (start === -1 || end === -1) {
    return []
  }
  const ids = commentBody.substring(start + COMMIT_ID_START_TAG.length, end)
  return ids
    .split('<!--')
    .map(id => id.replace('-->', '').trim())
    .filter(id => id !== '')
}

export function getReviewedCommitIdsBlock(commentBody: string): string {
  const start = commentBody.indexOf(COMMIT_ID_START_TAG)
  const end = commentBody.indexOf(COMMIT_ID_END_TAG)
  if (start === -1 || end === -1) {
    return ''
  }
  return commentBody.substring(start, end + COMMIT_ID_END_TAG.length)
}

export function addReviewedCommitId(
  commentBody: string,
  commitId: string
): string {
  const start = commentBody.indexOf(COMMIT_ID_START_TAG)
  const end = commentBody.indexOf(COMMIT_ID_END_TAG)
  if (start === -1 || end === -1) {
    return `${commentBody}\n${COMMIT_ID_START_TAG}\n<!-- ${commitId} -->\n${COMMIT_ID_END_TAG}`
  }
  const ids = commentBody.substring(start + COMMIT_ID_START_TAG.length, end)
  return `${commentBody.substring(
    0,
    start + COMMIT_ID_START_TAG.length
  )}${ids}<!-- ${commitId} -->\n${commentBody.substring(end)}`
}

export function getHighestReviewedCommitId(
  commitIds: string[],
  reviewedCommitIds: string[]
): string {
  for (let i = commitIds.length - 1; i >= 0; i--) {
    if (reviewedCommitIds.includes(commitIds[i])) {
      return commitIds[i]
    }
  }
  return ''
}

export function addInProgressStatus(
  commentBody: string,
  statusMsg: string
): string {
  const start = commentBody.indexOf(IN_PROGRESS_START_TAG)
  const end = commentBody.indexOf(IN_PROGRESS_END_TAG)
  if (start === -1 || end === -1) {
    return `${IN_PROGRESS_START_TAG}

Currently reviewing new changes in this PR...

${statusMsg}

${IN_PROGRESS_END_TAG}

---

${commentBody}`
  }
  return commentBody
}

export function removeInProgressStatus(commentBody: string): string {
  const start = commentBody.indexOf(IN_PROGRESS_START_TAG)
  const end = commentBody.indexOf(IN_PROGRESS_END_TAG)
  if (start !== -1 && end !== -1) {
    return (
      commentBody.substring(0, start) +
      commentBody.substring(end + IN_PROGRESS_END_TAG.length)
    )
  }
  return commentBody
}
