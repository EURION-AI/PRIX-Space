/**
 * SAFETY VALIDATION
 *
 * Safety checks for patches and fixes.
 * Infrastructure only - NEVER modifies LLM output.
 */

export interface SafetyCheckResult {
  safe: boolean
  reason?: string
}

/**
 * Check if a fix contains potentially unsafe patterns.
 * Used as a safety gate before applying fixes.
 * 
 * @param code - The code to check
 * @returns Safety check result
 */
export function checkUnsafePatterns(code: string): SafetyCheckResult {
  const unsafePatterns = [
    // Dangerous operations
    /eval\s*\(/i,
    /exec\s*\(/i,
    /system\s*\(/i,
    /child_process/i,
    /spawn\s*\(/i,
    /execSync\s*\(/i,
    
    // File system operations (context-dependent)
    /\.rm\s*\(/i,
    /\.unlink\s*\(/i,
    /\.rmdir\s*\(/i,
    
    // Network requests (context-dependent)
    /fetch\s*\(/i,
    /\.request\s*\(/i,
    /axios\./i,
    
    // Database operations (context-dependent)
    /\.drop\s*\(/i,
    /\.delete\s*\(/i,
    /\.truncate\s*\(/i,
  ]
  
  for (const pattern of unsafePatterns) {
    if (pattern.test(code)) {
      return {
        safe: false,
        reason: `Potentially unsafe pattern detected: ${pattern.source}`
      }
    }
  }
  
  return { safe: true }
}

/**
 * Check if a patch is too large (safety check for token limits).
 * 
 * @param patch - The patch to check
 * @param maxLines - Maximum allowed lines
 * @returns Safety check result
 */
export function checkPatchSize(patch: string, maxLines: number = 100): SafetyCheckResult {
  const lines = patch.split('\n').length
  
  if (lines > maxLines) {
    return {
      safe: false,
      reason: `Patch too large: ${lines} lines exceeds maximum of ${maxLines}`
    }
  }
  
  return { safe: true }
}

/**
 * Check if code contains suspicious comment patterns.
 * 
 * @param code - The code to check
 * @returns Safety check result
 */
export function checkSuspiciousComments(code: string): SafetyCheckResult {
  const suspiciousPatterns = [
    /TODO.*security/i,
    /FIXME.*security/i,
    /HACK.*security/i,
    /XXX.*security/i,
    /backdoor/i,
    /malicious/i,
  ]
  
  for (const pattern of suspiciousPatterns) {
    if (pattern.test(code)) {
      return {
        safe: false,
        reason: `Suspicious comment detected: ${pattern.source}`
      }
    }
  }
  
  return { safe: true }
}
