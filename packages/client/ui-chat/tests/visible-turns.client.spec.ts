import { describe, expect, it } from 'vitest'
import type { GroupKey, NodeKey, RenderEntry } from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  filterChatFlowByTurns, filterRailItemsByTurns, limitRailItems, windowTurnsAround,
} from '../src/client/chat/visible-turns.ts'

const node = (value: string): NodeKey => value as NodeKey
const group = (value: string): GroupKey => value as GroupKey

describe('Chat sliding turn window', () => {
  it('centers on the active turn with one neighbor on each side', () => {
    const turns = [1, 2, 3, 4, 5]
    expect(windowTurnsAround(turns, 3)).toEqual([2, 3, 4])
    expect(windowTurnsAround(turns, 1)).toEqual([1, 2, 3])
    expect(windowTurnsAround(turns, 5)).toEqual([3, 4, 5])
  })

  it('reuses small windows and falls back to the latest turns for an unknown center', () => {
    const small = [4, 5]
    expect(windowTurnsAround(small, 4)).toBe(small)
    const turns = [1, 2, 3, 4, 5]
    expect(windowTurnsAround(turns, 99)).toEqual([3, 4, 5])
    expect(windowTurnsAround(turns, null)).toEqual([3, 4, 5])
  })

  it('filters flow rows and drops session rows before the first visible turn', () => {
    const n1 = node('n1')
    const n2 = node('n2')
    const n3 = node('n3')
    const g2 = group('g2')
    const order = [n1, n2, n3]
    const entries: RenderEntry[] = [
      { kind: 'node', key: n1 },
      { kind: 'node', key: node('session-before') },
      { kind: 'group', key: g2 },
      { kind: 'node', key: n3 },
    ]
    const turnsOfNode = (key: string): number | undefined => key === 'n1' ? 1 : key === 'n2' ? 2 : key === 'n3' ? 3 : undefined
    const turnsOfGroup = (key: string): number | undefined => key === 'g2' ? 2 : undefined
    const filtered = filterChatFlowByTurns({
      order, entries, turns: new Set([2, 3]), turnOfNode: turnsOfNode, turnOfGroup: turnsOfGroup,
    })
    expect(filtered.order).toEqual([n2, n3])
    expect(filtered.entries).toEqual([{ kind: 'group', key: g2 }, { kind: 'node', key: n3 }])
    const all = filterChatFlowByTurns({
      order, entries, turns: new Set([1, 2, 3]), turnOfNode: turnsOfNode, turnOfGroup: turnsOfGroup,
    })
    expect(all.order).toBe(order)
    expect(all.entries).toBe(entries)
    const latest = filterChatFlowByTurns({
      order: [node('t1'), node('t2'), node('t3'), node('t4'), node('t5')],
      entries: [1, 2, 3, 4, 5].map(turn => ({ kind: 'node' as const, key: node(`t${String(turn)}`) })),
      turns: new Set([1, 2, 3]),
      turnOfNode: key => Number(key.slice(1)),
      turnOfGroup: () => undefined,
    })
    expect(latest.order).toEqual([node('t1'), node('t2'), node('t3')])
    expect(latest.entries.map(entry => entry.key)).toEqual([node('t1'), node('t2'), node('t3')])
  })

  it('filters rail marks by visible turns and limits the initial rail', () => {
    const items = [1, 2, 3, 4, 5].map(turn => ({ turn }))
    expect(filterRailItemsByTurns(items, new Set([2, 3, 4])).map(item => item.turn)).toEqual([2, 3, 4])
    expect(filterRailItemsByTurns(items, new Set([1, 2, 3, 4, 5]))).toBe(items)
    expect(limitRailItems(items).map(item => item.turn)).toEqual([3, 4, 5])
    expect(limitRailItems(items.slice(0, 2))).toEqual(items.slice(0, 2))
  })
})
