import {verifyEligibility} from './eligibility'

// This is a non-authoritative hint. Admission is rechecked under lock on the command.
export async function hasAutoFixQuota(owner: number, repo: string, isPrivate: boolean) {
  try {
    return (await verifyEligibility(owner, repo, isPrivate, 'fix')).eligible
  } catch {
    return false
  }
}
