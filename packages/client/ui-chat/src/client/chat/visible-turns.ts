/** Sliding three-Turn Chat window around the turn being read. */
import type { RenderEntry } from '@deepseek-ai/dsh-client-ui-conversation/client'

/** Most recent Turns the Chat flow keeps mounted at any time. */
export const MAX_VISIBLE_TURNS = 3

/**
 * Select the Turns around `center`: one before, the center, one after, filling
 * from the opposite side at an end so an open conversation still shows up to
 * three Turns. Fewer than or equal to three Turns pass through unchanged.
 * @param turns - available Turns in ascending order.
 * @param center - Turn owning the reading line, or null before it is known.
 * @param limit - maximum Turns to keep.
 * @returns Turns to keep, preserving ascending order.
 */
export function windowTurnsAround(
  turns: readonly number[],
  center: number | null,
  limit = MAX_VISIBLE_TURNS,
): readonly number[] {
  if (turns.length <= limit) return turns
  const index = center === null ? -1 : turns.indexOf(center)
  if (index < 0) return turns.slice(-limit)
  const before = Math.floor((limit - 1) / 2)
  const after = limit - 1 - before
  let start = Math.max(0, index - before)
  let end = Math.min(turns.length, index + 1 + after)
  if (end - start < limit) {
    if (start === 0) end = Math.min(turns.length, limit)
    else if (end === turns.length) start = Math.max(0, turns.length - limit)
  }
  return turns.slice(start, end)
}

/**
 * Drop flow rows outside the visible Turn set. When every loaded Turn remains
 * visible the original order and entry arrays are reused unchanged.
 * @param input - current flow order/entries, visible Turn set, and Turn lookups.
 * @returns the filtered order and entries.
 */
export function filterChatFlowByTurns(input: {
  readonly order: readonly string[]
  readonly entries: readonly RenderEntry[]
  readonly turns: ReadonlySet<number>
  readonly turnOfNode: (key: string) => number | undefined
  readonly turnOfGroup: (key: string) => number | undefined
}): { readonly order: readonly string[]; readonly entries: readonly RenderEntry[] } {
  const hidesTurn = input.order.some((key) => {
    const turn = input.turnOfNode(key)
    return turn !== undefined && !input.turns.has(turn)
  })
  if (!hidesTurn) return { order: input.order, entries: input.entries }
  const orderStart = input.order.findIndex((key) => {
    const turn = input.turnOfNode(key)
    return turn !== undefined && input.turns.has(turn)
  })
  let orderEnd = -1
  for (let index = input.order.length - 1; index >= 0; index--) {
    const turn = input.turnOfNode(input.order[index] as string)
    if (turn !== undefined && input.turns.has(turn)) { orderEnd = index; break }
  }
  const entryStart = input.entries.findIndex((entry) => {
    const turn = entry.kind === 'node' ? input.turnOfNode(entry.key) : input.turnOfGroup(entry.key)
    return turn !== undefined && input.turns.has(turn)
  })
  let entryEnd = -1
  for (let index = input.entries.length - 1; index >= 0; index--) {
    const entry = input.entries[index] as RenderEntry
    const turn = entry.kind === 'node' ? input.turnOfNode(entry.key) : input.turnOfGroup(entry.key)
    if (turn !== undefined && input.turns.has(turn)) { entryEnd = index; break }
  }
  const order = orderStart < 0 || orderEnd < orderStart
    ? []
    : input.order.slice(orderStart, orderEnd + 1).filter((key) => {
      const turn = input.turnOfNode(key)
      return turn === undefined || input.turns.has(turn)
    })
  const entries = entryStart < 0 || entryEnd < entryStart
    ? []
    : input.entries.slice(entryStart, entryEnd + 1).filter((entry) => {
      const turn = entry.kind === 'node' ? input.turnOfNode(entry.key) : input.turnOfGroup(entry.key)
      return turn === undefined || input.turns.has(turn)
    })
  return { order, entries }
}

/**
 * Keep only rail marks for visible Turns.
 * @param items - merged rail items ascending by Turn.
 * @param turns - visible Turn set.
 * @returns the original array when every item stays visible, else the filtered list.
 */
export function filterRailItemsByTurns<Item extends { readonly turn: number }>(
  items: readonly Item[],
  turns: ReadonlySet<number>,
): readonly Item[] {
  const filtered = items.filter(item => turns.has(item.turn))
  return filtered.length === items.length ? items : filtered
}

/**
 * Limit rail marks to the newest `limit` entries.
 * @param items - rail items ascending by Turn.
 * @param limit - maximum marks.
 * @returns original array when it fits, otherwise its newest slice.
 */
export function limitRailItems<Item extends { readonly turn: number }>(
  items: readonly Item[],
  limit = MAX_VISIBLE_TURNS,
): readonly Item[] {
  return items.length <= limit ? items : items.slice(-limit)
}
