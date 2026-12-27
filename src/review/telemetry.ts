import * as fs from 'fs'

const info: (msg: string) => void = console.log
const warning: (msg: string) => void = console.warn
const debug: (...args: any[]) => void =
  process.env.LOG_LEVEL === 'debug' ? console.log.bind(console) : () => {}

export interface DailyStats {
  date: string
  totalReviews: number
  strictParse: number
  fallbackParse: number
  rawFallback: number
  lgtm: number
  empty: number
  highConfidence: number
  mediumConfidence: number
  lowConfidence: number
  autoPREligible: number
  commentOnly: number
  avgTokensPerReview: number
  avgResponseTime: number
}

export interface LearningStats {
  date: string
  acceptedPRs: number
  rejectedPRs: number
  modifiedPRs: number
  autoPRSuccessRate: number
  acceptanceRatio: number
}

export interface ConfidenceWeights {
  parser: number
  llm: number
  remedy: number
  indicators: number
}

const TELEMETRY_FILE = 'daily_stats.json'
const LEARNING_FILE = 'learning_stats.json'

export const confidenceWeights: ConfidenceWeights = {
  parser: 25,
  llm: 35,
  remedy: 30,
  indicators: 10
}

export const loadDailyStats = (): DailyStats => {
  const today = new Date().toISOString().split('T')[0]
  try {
    if (fs.existsSync(TELEMETRY_FILE)) {
      const data = JSON.parse(fs.readFileSync(TELEMETRY_FILE, 'utf8'))
      if (data.date === today) return data
    }
  } catch (e) {
    info(`Could not load telemetry: ${e}`)
  }
  return {
    date: today,
    totalReviews: 0,
    strictParse: 0,
    fallbackParse: 0,
    rawFallback: 0,
    lgtm: 0,
    empty: 0,
    highConfidence: 0,
    mediumConfidence: 0,
    lowConfidence: 0,
    autoPREligible: 0,
    commentOnly: 0,
    avgTokensPerReview: 0,
    avgResponseTime: 0
  }
}

export const saveDailyStats = (stats: DailyStats): void => {
  try {
    fs.writeFileSync(TELEMETRY_FILE, JSON.stringify(stats, null, 2))
  } catch (e) {
    warning(`Failed to save telemetry: ${e}`)
  }
}

export const loadLearningStats = (): LearningStats => {
  const today = new Date().toISOString().split('T')[0]
  try {
    if (fs.existsSync(LEARNING_FILE)) {
      const data = JSON.parse(fs.readFileSync(LEARNING_FILE, 'utf8'))
      if (data.date === today) return data
    }
  } catch (e) {
    info(`Could not load learning stats: ${e}`)
  }
  return {
    date: today,
    acceptedPRs: 0,
    rejectedPRs: 0,
    modifiedPRs: 0,
    autoPRSuccessRate: 0,
    acceptanceRatio: 0
  }
}

export const saveLearningStats = (stats: LearningStats): void => {
  try {
    fs.writeFileSync(LEARNING_FILE, JSON.stringify(stats, null, 2))
  } catch (e) {
    warning(`Failed to save learning stats: ${e}`)
  }
}

export const dailyStats = loadDailyStats()
export const learningStats = loadLearningStats()

export const adjustWeights = (metrics: LearningStats): void => {
  const originalWeights = {...confidenceWeights}

  if (metrics.autoPRSuccessRate < 0.7 && metrics.acceptedPRs > 5) {
    confidenceWeights.llm = Math.max(20, confidenceWeights.llm - 5)
    confidenceWeights.remedy = Math.min(35, confidenceWeights.remedy + 5)
    info(
      `📊 Adjusted weights: low success rate (${metrics.autoPRSuccessRate}) - increased AST validation weight`
    )
  }

  if (metrics.acceptanceRatio > 0.8 && metrics.acceptedPRs > 10) {
    confidenceWeights.llm = Math.min(35, confidenceWeights.llm + 5)
    confidenceWeights.parser = Math.max(25, confidenceWeights.parser - 5)
    info(
      `📊 Adjusted weights: high acceptance ratio (${metrics.acceptanceRatio}) - increased LLM confidence weight`
    )
  }

  if (JSON.stringify(originalWeights) !== JSON.stringify(confidenceWeights)) {
    info(`📊 New confidence weights: ${JSON.stringify(confidenceWeights)}`)
  }
}

export const recordPROutcome = (
  outcome: 'accepted' | 'rejected' | 'modified'
): void => {
  if (outcome === 'accepted') learningStats.acceptedPRs++
  else if (outcome === 'rejected') learningStats.rejectedPRs++
  else learningStats.modifiedPRs++

  const total = learningStats.acceptedPRs + learningStats.rejectedPRs
  if (total > 0) {
    learningStats.autoPRSuccessRate = learningStats.acceptedPRs / total
    learningStats.acceptanceRatio =
      learningStats.acceptedPRs /
      (learningStats.acceptedPRs + learningStats.modifiedPRs)
  }

  saveLearningStats(learningStats)
  info(
    `📊 PR outcome recorded: ${outcome} (success rate: ${learningStats.autoPRSuccessRate.toFixed(
      2
    )}, acceptance: ${learningStats.acceptanceRatio.toFixed(2)})`
  )
  adjustWeights(learningStats)
}

export const recordParserMetric = (
  type: 'strictParse' | 'fallbackParse' | 'rawFallback' | 'lgtm' | 'empty',
  confidence?: 'high' | 'medium' | 'low'
): void => {
  if (type === 'lgtm' || type === 'empty') {
    dailyStats[type] += 0.3
  } else {
    dailyStats[type]++
  }

  dailyStats.totalReviews++

  if (confidence) {
    if (confidence === 'high') dailyStats.highConfidence++
    if (confidence === 'medium') dailyStats.mediumConfidence++
    if (confidence === 'low') dailyStats.lowConfidence++
  }

  debug(
    `📊 Parser metric: ${type} = ${dailyStats[type]} (total: ${dailyStats.totalReviews})`
  )
  saveDailyStats(dailyStats)
}

export const recordConfidenceAction = (
  action: 'autoPR' | 'commentOnly'
): void => {
  if (action === 'autoPR') dailyStats.autoPREligible++
  if (action === 'commentOnly') dailyStats.commentOnly++
  saveDailyStats(dailyStats)
}

export const extractLLMConfidence = (response: string): number => {
  const match = response.match(/confidence[:\s]+(\d+)%?/i)
  if (match) return parseInt(match[1], 10) / 100

  const highCertainty =
    /\b(certain|definitely|clearly|obvious|critical|severe)\b/i
  const lowCertainty = /\b(maybe|possibly|might|could|unclear|consider)\b/i
  if (highCertainty.test(response)) return 0.9
  if (lowCertainty.test(response)) return 0.5
  return 0.7
}

export const calculateSemanticConfidence = (
  parserConfidence: 'high' | 'medium' | 'low',
  llmConfidence: number,
  hasRemedy: boolean,
  astValid: boolean,
  hasReviewIndicators: boolean
): 'high' | 'medium' | 'low' => {
  let score = 0
  if (parserConfidence === 'high') score += confidenceWeights.parser
  else if (parserConfidence === 'medium')
    score += Math.floor(confidenceWeights.parser * 0.67)
  else score += Math.floor(confidenceWeights.parser * 0.33)

  score += Math.floor(llmConfidence * confidenceWeights.llm)

  if (hasRemedy && astValid) score += confidenceWeights.remedy
  else if (hasRemedy) score += Math.floor(confidenceWeights.remedy * 0.6)

  if (hasReviewIndicators) score += confidenceWeights.indicators

  if (score >= 50) return 'high'
  if (score >= 25) return 'medium'
  return 'low'
}

export const isAutoPREligible = (
  confidence: 'high' | 'medium' | 'low',
  hasRemedy: boolean,
  astValid: boolean
): boolean => {
  if (!astValid) return false
  if (!hasRemedy) return false
  return confidence === 'high'
}

export const isCommentOnly = (confidence: 'high' | 'medium' | 'low'): boolean =>
  confidence !== 'high'
