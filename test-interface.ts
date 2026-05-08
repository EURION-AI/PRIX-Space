// Test file to verify ReviewContext interface
import { ReviewContext } from '../core/types'

// Test function to verify interface works
function testContext(context: ReviewContext): void {
  console.log('headSha:', context.headSha)
  console.log('Available properties:', Object.keys(context))
}

export { testContext }
