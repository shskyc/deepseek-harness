/** Highest reasoning effort selection for a model route. */

import type { ModelReasoning, ModelReasoningEffort } from '@deepseek-ai/dsh-api-settings-controller/types'

/** Known adapter effort ids, ordered from least to most reasoning. */
const EFFORT_RANK: Readonly<Record<string, number>> = {
  off: 0,
  min: 1,
  minimum: 1,
  low: 1,
  medium: 2,
  standard: 2,
  high: 3,
  max: 4,
  ultra: 5,
}

function rank(effort: ModelReasoningEffort): number {
  return EFFORT_RANK[effort.id] ?? 0
}

/**
 * The effort to use when a model is switched, preferring the strongest
 * reasoning level over the adapter's `defaultEffort`.
 */
export function highestEffort(reasoning: ModelReasoning | undefined): string | undefined {
  if (reasoning === undefined) return undefined
  const active = reasoning.efforts.filter((effort) => effort.id !== 'off')
  const pool = active.length > 0 ? active : reasoning.efforts
  if (pool.length === 0) return reasoning.defaultEffort
  return pool.reduce((best, effort) => (rank(effort) > rank(best) ? effort : best)).id
}

/** Spread into a ModelSelection: no key when the model exposes no effort. */
export function highestEffortSelection(reasoning: ModelReasoning | undefined): { reasoningEffort: string } | Record<string, never> {
  const effort = highestEffort(reasoning)
  return effort === undefined ? {} : { reasoningEffort: effort }
}
