/** Chat presentation derived from Host-backed detail, collapse timing, and folded replies. */

import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import {
  DEFAULT_FOLDED_REPLIES, DEFAULT_VISIBLE_TURN_LIMIT, VISIBLE_TURN_LIMITS,
  type CollapseTiming, type FoldedReplies, type TranscriptViewMode, type VisibleTurnLimit,
} from '../chat-settings.ts'
export {
  COLLAPSE_TIMINGS, FOLDED_REPLIES, VISIBLE_TURN_LIMITS,
  type CollapseTiming, type FoldedReplies, type VisibleTurnLimit,
} from '../chat-settings.ts'

/** Presentation capabilities that one work-details mode enables. */
export interface ChatPresentationPolicy {
  /** Preference identity for layout resets and diagnostics; renderers select the capabilities below. */
  readonly mode: TranscriptViewMode
  /** Saved collapse timing; completion retains the default immediate folding and scrolling. */
  readonly collapseTiming: CollapseTiming
  /** Assistant replies that stay visible while a completed Turn folds: every reply, or only the final answer. */
  readonly foldedReplies: FoldedReplies
  /** Mounted Turn window size around the current Turn (odd; current stays centered). */
  readonly visibleTurnLimit: VisibleTurnLimit
  /** Whether a normally completed Turn folds its process rows behind the whole-Turn control. */
  readonly foldCompletedTurns: boolean
  /** Collapsible group headers for all Turns, historical Turns only, or no Turns. */
  readonly stepGrouping: 'collapsed' | 'history' | 'none'
  /** Show the running command, path, query, or reasoning detail in group titles. */
  readonly liveProcessDetail: boolean
  /** Whether a settled reasoning row previews its first line beside the Think title. */
  readonly settledReasoningPreview: boolean
  /** Whether program call rows show their source row and sub-calls open, without a collapse action. */
  readonly programCallsOpen: boolean
}

const POLICIES: Readonly<Record<TranscriptViewMode, Omit<ChatPresentationPolicy, 'collapseTiming' | 'foldedReplies' | 'visibleTurnLimit'>>> = {
  compact: {
    mode: 'compact',
    foldCompletedTurns: true,
    stepGrouping: 'collapsed',
    liveProcessDetail: false,
    settledReasoningPreview: false,
    programCallsOpen: false,
  },
  standard: {
    mode: 'standard',
    foldCompletedTurns: true,
    stepGrouping: 'collapsed',
    liveProcessDetail: true,
    settledReasoningPreview: true,
    programCallsOpen: false,
  },
  detailed: {
    mode: 'detailed',
    foldCompletedTurns: true,
    stepGrouping: 'history',
    liveProcessDetail: true,
    settledReasoningPreview: true,
    programCallsOpen: false,
  },
  verbose: {
    mode: 'verbose',
    foldCompletedTurns: false,
    stepGrouping: 'none',
    liveProcessDetail: false,
    settledReasoningPreview: true,
    programCallsOpen: true,
  },
}

const POLICY_CACHE = new Map<string, ChatPresentationPolicy>()

/**
 * Resolve a stable policy for one detail mode, collapse timing, folded-reply choice, and window size.
 * @param mode - persisted work-details mode.
 * @param collapseTiming - persisted timing; defaults to immediate completion folding.
 * @param foldedReplies - persisted folded-reply choice; defaults to keeping every reply visible.
 * @param visibleTurnLimit - persisted mounted Turn count; defaults to three Turns around the current.
 * @returns the same policy object for the same choices.
 */
export function presentationPolicyFor(
  mode: TranscriptViewMode,
  collapseTiming: CollapseTiming = 'completion',
  foldedReplies: FoldedReplies = DEFAULT_FOLDED_REPLIES,
  visibleTurnLimit: VisibleTurnLimit = DEFAULT_VISIBLE_TURN_LIMIT,
): ChatPresentationPolicy {
  const limit = VISIBLE_TURN_LIMITS.includes(visibleTurnLimit) ? visibleTurnLimit : DEFAULT_VISIBLE_TURN_LIMIT
  const key = `${mode}:${collapseTiming}:${foldedReplies}:${limit}`
  const cached = POLICY_CACHE.get(key)
  if (cached !== undefined) return cached
  const policy: ChatPresentationPolicy = {
    ...POLICIES[mode], collapseTiming, foldedReplies, visibleTurnLimit: limit,
  }
  POLICY_CACHE.set(key, policy)
  return policy
}

/**
 * Combine Host-backed detail, persisted timing, folded replies, and window size without owning subscriptions.
 * @param mode - live work-details mode.
 * @param collapseTiming - live Host-backed collapse timing.
 * @param foldedReplies - live Host-backed folded-reply choice.
 * @param visibleTurnLimit - live Host-backed mounted Turn window size.
 * @returns observable policy whose subscriptions follow all preferences.
 */
export function derivePresentationPolicy(
  mode: ObservableSnapshot<TranscriptViewMode>,
  collapseTiming: ObservableSnapshot<CollapseTiming>,
  foldedReplies: ObservableSnapshot<FoldedReplies>,
  visibleTurnLimit?: ObservableSnapshot<VisibleTurnLimit>,
): ObservableSnapshot<ChatPresentationPolicy> {
  return {
    getSnapshot: () => presentationPolicyFor(
      mode.getSnapshot(), collapseTiming.getSnapshot(), foldedReplies.getSnapshot(),
      visibleTurnLimit?.getSnapshot() ?? DEFAULT_VISIBLE_TURN_LIMIT,
    ),
    subscribe: (listener) => {
      const unsubscribeMode = mode.subscribe(listener)
      const unsubscribeTiming = collapseTiming.subscribe(listener)
      const unsubscribeReplies = foldedReplies.subscribe(listener)
      const unsubscribeLimit = visibleTurnLimit?.subscribe(listener)
      return () => { unsubscribeMode(); unsubscribeTiming(); unsubscribeReplies(); unsubscribeLimit?.() }
    },
  }
}
