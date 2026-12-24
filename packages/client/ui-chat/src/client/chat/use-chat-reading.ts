/** Follow-tail ownership, saved-position restoration, and sampled reader movement. */
import { useLayoutEffect, useState } from 'react'
import type { ChatScrollPosition, ChatViewSlotProps } from '../contract/slots.ts'
import type { ChatViewport, ViewportLanding, ViewportScroll } from './use-chat-viewport.ts'
import { useScrollFollow, type ScrollFollow, type ViewportMetrics } from './use-scroll-follow.ts'

const FOLLOW_THRESHOLD = 24
const SCROLL_SAMPLE_INTERVAL_MS = 500
/** Pointer/touch gestures keep layout follow at bay until their scroll arrives or the gesture ends. */
const READER_GESTURE_HOLD_MS = 1_200

/** Synchronous reader input classification, before the browser delivers its scroll event. */
export type ReaderInputIntent = 'awayFromBottom' | 'towardBottom' | 'gesture' | 'other'

/** Reading facts that affect Chat chrome and initial rail placement. */
export interface ChatReadingState {
  readonly initialized: boolean
  readonly followingTail: boolean
  readonly activeTurn: number | null
  /** Last actual reader movement direction; null until the reader moves. */
  readonly readDirection?: 'previous' | 'next' | null
  /** Whether the scrollport is currently at its start/end; drives window edge loading without a Turn change. */
  readonly atTop?: boolean
  readonly atBottom?: boolean
  /** Monotonic reader input/scroll serial; lets window sliding consume each input once. */
  readonly readerSerial?: number
}

/** Settled reader position delivered to history-navigation policy. */
export interface ReadingSample {
  readonly position: ChatScrollPosition | null
  readonly movedByReader: boolean
  readonly followingTail: boolean
}

type PositionStore = ChatViewSlotProps['chatScroll']

/** Owns reading policy and its cancellable sampling work, without DOM access. */
export class ChatReading {
  private sampleTimer: number | null = null
  private probeFrame: number | null = null
  private sampled: ((sample: ReadingSample) => void) | null = null
  /** Expiry of a pointer/touch gesture holding layout follow before its scroll arrives. */
  private holdUntil = 0
  /** The pending reader movement was toward earlier content; a later clamp cannot re-lock follow. */
  private pendingAwayFromBottom = false
  private gestureHeld = false
  private readerSerial = 0
  private tailMounted = true
  private pinnedTurn: number | null = null

  constructor(
    private readonly viewport: ChatViewport,
    private store: PositionStore,
    private state: ChatReadingState,
    private readonly onChange: (state: ChatReadingState) => void,
    private readonly follow: ScrollFollow,
  ) {}

  /**
   * Expose pending reader ownership to navigation and resize handlers.
   * @returns whether reader input still awaits interval or scrollend sampling.
   */
  get pending(): boolean { return this.sampleTimer !== null }
  /**
   * Expose a pointer/touch gesture waiting for its first scroll delivery.
   * @returns whether layout growth must not follow while the gesture is active.
   */
  get holding(): boolean { return this.holdUntil > 0 && Date.now() < this.holdUntil }
  /** @returns whether the reader holds a non-collapsed text selection inside the transcript. */
  get selecting(): boolean { return this.viewport.hasReaderSelection() }
  /**
   * Expose the active follow policy.
   * @returns whether content growth retains bottom-follow ownership.
   */
  get followingTail(): boolean { return this.state.followingTail }

  /**
   * Adopt the committed Session's scroll memory.
   * @param store - scroll memory for the current Session.
   */
  setStore(store: PositionStore): void { this.store = store }

  /**
   * Tell the reading policy whether the mounted window still reaches the loaded tail.
   * A sliding window's floor is not the conversation floor and must not re-lock follow.
   * @param value - true when no loaded Turn after the window has been trimmed.
   */
  setTailMounted(value: boolean): void { this.tailMounted = value }

  /**
   * Connect history policy to settled reading observations.
   * @param sampled - receives settled reader positions.
   * @returns a disposer that disconnects only this listener.
   */
  connect(sampled: (sample: ReadingSample) => void): () => void {
    this.sampled = sampled
    return () => { if (this.sampled === sampled) this.sampled = null }
  }

  /** Cancel timers and animation frames and detach the sample listener. */
  dispose(): void {
    this.cancelPending()
    this.holdUntil = 0
    this.pendingAwayFromBottom = false
    this.sampled = null
  }

  /** Release bottom follow and pending sampling for an explicit navigation. */
  pauseFollowing(): void {
    this.cancelPending()
    this.holdUntil = 0
    this.pendingAwayFromBottom = false
    this.viewport.clearReadingAnchor()
    this.publish({ ...this.state, followingTail: false })
  }

  /**
   * Land at the current floor and clear saved reader position.
   * @param behavior - immediate positioning, or one native animation when the reader's own input moved the tail.
   */
  followTail(behavior: 'instant' | 'smooth' = 'instant'): void {
    this.holdUntil = 0
    this.pendingAwayFromBottom = false
    const landing = this.viewport.scrollToBottom(this.follow, behavior)
    if (landing === null) return
    this.cancelPending()
    this.commit(landing, true, this.state.activeTurn ?? this.viewport.latestTurn, true, true)
    this.refreshActiveTurn()
  }

  /**
   * Follow the tail on the active fold's animation clock.
   * @param input - whether the reader's own input requests the landing rather than a content change.
   * @returns whether a fold batch owns the tail movement instead of a separate scroll animation.
   */
  followInputFold(input: boolean): boolean {
    this.cancelPending()
    this.holdUntil = 0
    this.pendingAwayFromBottom = false
    return this.viewport.followInputFold(this.follow, input)
  }

  /**
   * Let fold batches read follow intent and commit their tail landings.
   * @returns a disposer that disconnects this reading policy from the viewport.
   */
  bindFolds(): () => void {
    return this.viewport.bindReader({
      follow: this.follow,
      landedAtTail: (landing) => {
        this.cancelPending()
        this.commit(landing, true, this.state.activeTurn ?? this.viewport.latestTurn, true, true)
        this.refreshActiveTurn()
      },
      pending: () => this.pending || this.holding,
    })
  }

  /** Stop a native follow animation where it is; the next sampled position decides follow intent. */
  interruptFollow(): void {
    this.viewport.interruptFollow(this.follow)
  }

  /**
   * Adopt reader input synchronously before its scroll event arrives. Upward input releases
   * follow immediately when the scrollport can move; pointer/touch gestures hold layout follow
   * until their scroll arrives or the gesture ends.
   * @param intent - classified reader input.
   */
  onIntent(intent: ReaderInputIntent): void {
    this.pinnedTurn = null
    this.interruptFollow()
    if (intent === 'awayFromBottom') {
      this.gestureHeld = false
      this.readerSerial += 1
      this.holdUntil = 0
      this.pendingAwayFromBottom = false
      const scroll = this.viewport.readScroll()
      if (scroll === null || scroll.metrics.floor <= 0.5) {
        // Still publish the input serial so a short sliding window can consume the gesture.
        if (scroll !== null) this.publish({ ...this.state })
        return
      }
      this.cancelPending()
      this.viewport.rememberReadingAnchor()
      // At the top no scroll event follows an upward wheel; resolve the visible Turn now so the
      // window can slide and load older content from the intent itself. Drop any cached landing
      // turn first: it can still name the latest Turn after layout moved under the same offset.
      this.viewport.invalidate()
      const activeTurn = this.viewport.readVisibleTurn(scroll.metrics) ?? this.state.activeTurn
      const atTop = scroll.metrics.top <= 0.5
      const atBottom = Math.abs(scroll.metrics.top - scroll.metrics.floor) <= 0.5
      this.publish({
        ...this.state, followingTail: false, activeTurn, readDirection: 'previous', atTop, atBottom,
      })
      return
    }
    if (intent === 'gesture') {
      this.gestureHeld = true
      this.holdUntil = Date.now() + READER_GESTURE_HOLD_MS
      this.setDirection(null)
      return
    }
    if (intent === 'towardBottom') {
      this.gestureHeld = false
      this.readerSerial += 1
      this.holdUntil = 0
      const scroll = this.viewport.readScroll()
      if (scroll === null) {
        this.setDirection('next')
        return
      }
      this.viewport.invalidate()
      const activeTurn = this.viewport.readVisibleTurn(scroll.metrics) ?? this.state.activeTurn
      const atTop = scroll.metrics.top <= 0.5
      const atBottom = Math.abs(scroll.metrics.top - scroll.metrics.floor) <= 0.5
      this.publish({
        ...this.state, activeTurn, readDirection: 'next', atTop, atBottom,
      })
      return
    }
    this.gestureHeld = false
    this.holdUntil = 0
  }

  /** End a pointer/touch gesture that did not deliver a scroll; a text selection pins reading. */
  onIntentEnd(): void {
    this.gestureHeld = false
    this.holdUntil = 0
    if (this.selecting && this.state.followingTail) {
      this.cancelPending()
      this.pendingAwayFromBottom = false
      this.viewport.rememberReadingAnchor()
      this.publish({ ...this.state, followingTail: false, readDirection: null })
    }
  }

  /** Restore the Session's semantic position, or follow the tail when none is saved. */
  restore(): void {
    this.pinnedTurn = null
    this.holdUntil = 0
    this.pendingAwayFromBottom = false
    const saved = this.store.read()
    if (saved === null) { this.followTail(); return }
    const landing = this.viewport.restore(saved)
    if (landing === null) return
    this.cancelPending()
    const following = this.follow.nearBottom(landing.metrics)
    const activeTurn = this.viewport.readVisibleTurn(landing.metrics)
      ?? landing.turn ?? (following ? this.viewport.latestTurn : this.state.activeTurn)
    this.commit(landing, following, activeTurn, following, true)
    if (!this.state.followingTail) this.viewport.rememberReadingAnchor()
    if (!this.state.followingTail && landing.position === null) {
      const position = this.viewport.capturePosition()
      if (position !== null) this.store.save(position)
    }
    this.refreshActiveTurn()
  }

  /**
   * Adopt a known landing without rediscovering its anchor.
   * @param landing - measured navigation result that replaces pending reader input.
   */
  acceptNavigation(landing: ViewportLanding): void {
    this.cancelPending()
    this.holdUntil = 0
    this.pendingAwayFromBottom = false
    // An explicit turn jump detaches bottom follow even when the target lands at the floor.
    this.pinnedTurn = landing.turn
    const following = landing.turn === null ? this.follow.nearBottom(landing.metrics) : false
    this.commit(landing, following, landing.turn ?? (following ? this.viewport.latestTurn : this.state.activeTurn), true, true)
    if (!following) this.viewport.rememberReadingAnchor()
  }

  /** Capture the visible reading row before a sliding window changes which rows exist. */
  readonly rememberReadingAnchor = (): void => {
    this.viewport.rememberReadingAnchor()
  }

  /**
   * Retain reading policy while history changes the anchor's geometry.
   * @param landing - compensated position that retains the current reading policy.
   */
  preservePosition(landing: ViewportLanding): void {
    this.cancelPending()
    this.holdUntil = 0
    this.pendingAwayFromBottom = false
    this.commit(landing, this.state.followingTail, this.state.activeTurn)
  }

  /**
   * Handle pinned layout movement and reader arrivals at the floor immediately.
   * @param scroll - attributed scroll delivery; other reader movement remains pending until sampled.
   */
  readonly onScroll = (scroll: ViewportScroll): void => {
    // Native follow animation progress is not reader movement; scrollend settles it.
    if (this.follow.animating) return
    const selecting = this.selecting
    // A clamp or layout movement during reader input is not proof the reader returned to the tail.
    if (!scroll.movedByReader && (this.pending || this.holding || selecting)) return
    const heldGesture = this.gestureHeld
    if (scroll.movedByReader) {
      this.pinnedTurn = null
      this.readerSerial += 1
      this.holdUntil = 0
    }
    this.updateEdge(scroll.metrics)
    // A pointer/touch gesture's first upward scroll owns the viewport before the sample interval,
    // while still sampling its landing so the active Turn and window follow the reader.
    if (heldGesture && scroll.movedByReader && scroll.movedAwayFromBottom === true) {
      this.pendingAwayFromBottom = false
      this.cancelPending()
      this.viewport.rememberReadingAnchor()
      const activeTurn = this.viewport.readVisibleTurn(scroll.metrics) ?? this.state.activeTurn
      this.publish({ ...this.state, followingTail: false, activeTurn, readDirection: 'previous' })
    }
    if (!scroll.movedByReader && this.state.followingTail && !selecting) {
      this.followTail()
      this.sampled?.({ position: null, movedByReader: false, followingTail: true })
      return
    }
    if (scroll.movedByReader && !selecting && this.tailMounted
      && this.state.readDirection !== 'previous'
      && Math.abs(scroll.metrics.top - scroll.metrics.floor) < 1) {
      this.followTail()
      this.sampled?.({ position: null, movedByReader: true, followingTail: true })
      return
    }
    if (scroll.movedByReader) {
      this.pendingAwayFromBottom = scroll.movedAwayFromBottom === true
      if (scroll.movedAwayFromBottom === true) this.setDirection('previous')
      else if (this.state.readDirection !== 'previous' || heldGesture) this.setDirection('next')
    }
    if (selecting && this.state.followingTail) {
      this.pendingAwayFromBottom = false
      this.viewport.rememberReadingAnchor()
      this.publish({ ...this.state, followingTail: false, readDirection: null })
    }
    this.sampleTimer ??= window.setTimeout(this.flushSample, SCROLL_SAMPLE_INTERVAL_MS)
  }

  /**
   * Settle pending reader movement; only the outer scroller can finish its native follow animation.
   * @param outer - whether the event belongs to the outer scroller rather than a process body.
   */
  readonly onScrollEnd = (outer = true): void => {
    if (this.follow.animating) {
      if (!outer) return
      const scroll = this.viewport.readScroll()
      if (scroll === null) return
      if (this.follow.settle(scroll.metrics)) {
        this.followTail()
        return
      }
      this.viewport.acknowledge(scroll.metrics)
      this.publish({ ...this.state, followingTail: false })
      this.viewport.rememberReadingAnchor()
      this.refreshActiveTurn()
      return
    }
    this.flushSample()
  }

  /** Reconcile a layout change without overriding unsampled reader input. */
  onResize(): void {
    if (this.pending || this.holding || this.selecting) return
    if (this.state.followingTail) this.followTail()
    else this.refreshActiveTurn()
  }

  /** Resolve the active turn from tail ownership or a coalesced reading-line probe. */
  refreshActiveTurn(): void {
    if (this.pending || this.holding) return
    if (this.probeFrame !== null) return
    if (typeof requestAnimationFrame !== 'function') this.probe()
    else this.probeFrame = requestAnimationFrame(this.probe)
  }

  private commit(
    landing: ViewportLanding, followingTail: boolean, activeTurn: number | null,
    initialized = true, clearDirection = false,
  ): void {
    if (followingTail) this.store.save(null)
    else if (landing.position !== null) this.store.save(landing.position)
    this.publish({
      ...this.state,
      initialized,
      followingTail,
      activeTurn,
      atTop: landing.metrics.top <= 0.5,
      atBottom: Math.abs(landing.metrics.top - landing.metrics.floor) <= 0.5,
      ...(clearDirection ? { readDirection: null } : {}),
    })
  }

  private updateEdge(metrics: ViewportMetrics): void {
    const atTop = metrics.top <= 0.5
    const atBottom = Math.abs(metrics.top - metrics.floor) <= 0.5
    if ((this.state.atTop ?? false) === atTop && (this.state.atBottom ?? false) === atBottom) return
    this.publish({ ...this.state, atTop, atBottom })
  }

  private setDirection(direction: 'previous' | 'next' | null): void {
    if ((this.state.readDirection ?? null) === direction) return
    this.publish({ ...this.state, readDirection: direction })
  }

  private publish(state: ChatReadingState): void {
    state = { ...state, readerSerial: this.readerSerial }
    const wasFollowing = this.state.followingTail
    const previousDirection = this.state.readDirection ?? null
    const nextDirection = state.readDirection ?? null
    this.follow.setFollowing(state.followingTail)
    if (state.initialized === this.state.initialized && state.followingTail === this.state.followingTail
      && state.activeTurn === this.state.activeTurn && previousDirection === nextDirection
      && state.readerSerial === this.state.readerSerial
      && (state.atTop ?? false) === (this.state.atTop ?? false)
      && (state.atBottom ?? false) === (this.state.atBottom ?? false)) return
    this.state = state
    if (!wasFollowing && state.followingTail) this.viewport.clearReadingAnchor()
    this.onChange(state)
  }

  private cancelPending(): void {
    if (this.sampleTimer !== null) window.clearTimeout(this.sampleTimer)
    if (this.probeFrame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.probeFrame)
    this.sampleTimer = null
    this.probeFrame = null
  }

  private readonly probe = (): void => {
    this.probeFrame = null
    if (this.pending) return
    const scroll = this.viewport.readScroll()
    if (scroll === null) return
    const activeTurn = this.pinnedTurn ?? this.viewport.readVisibleTurn(scroll.metrics) ?? this.viewport.latestTurn
    this.updateEdge(scroll.metrics)
    this.publish({ ...this.state, initialized: true, activeTurn })
  }

  private readonly flushSample = (): void => {
    if (!this.pending) return
    this.cancelPending()
    if (this.holding) {
      this.pendingAwayFromBottom = false
      return
    }
    const scroll = this.viewport.readScroll()
    if (scroll === null) return
    this.updateEdge(scroll.metrics)
    const pendingAwayFromBottom = this.pendingAwayFromBottom
    this.pendingAwayFromBottom = false
    const selecting = this.selecting
    let followingTail = false
    if (this.state.followingTail && !selecting) {
      followingTail = this.follow.sample(scroll.metrics, scroll.movedByReader)
      // A shrink clamp during an upward reader movement must not turn into re-locked follow.
      if (pendingAwayFromBottom && !scroll.movedByReader && followingTail) followingTail = false
    } else {
      // Reading never re-locks from geometry; only explicit input, arrival at the floor, or a new send follows.
      this.follow.sample(scroll.metrics, false)
    }
    let position: ChatScrollPosition | null = null
    if (!scroll.movedByReader && followingTail) this.followTail()
    else {
      position = followingTail ? null : this.viewport.capturePosition()
      this.viewport.acknowledge(scroll.metrics)
      if (followingTail || position !== null) this.store.save(position)
      const activeTurn = this.pinnedTurn ?? this.viewport.readVisibleTurn(scroll.metrics) ?? this.viewport.latestTurn
      this.publish({ ...this.state, initialized: true, followingTail, activeTurn })
      if (!followingTail) this.viewport.rememberReadingAnchor()
    }
    this.sampled?.({ position, movedByReader: scroll.movedByReader, followingTail })
  }
}

/**
 * Retain reading policy and expose only changes in visible reading state.
 * @param viewport - turn-aware DOM operations.
 * @param store - Session-owned semantic scroll memory.
 * @param initialTurn - latest loaded turn before the first landing.
 * @returns the reading owner and its React-visible state.
 */
export function useChatReading(
  viewport: ChatViewport, store: PositionStore, initialTurn: number | null,
): { reading: ChatReading; state: ChatReadingState } {
  const [state, setState] = useState<ChatReadingState>(() => ({
    initialized: false,
    followingTail: store.read() === null,
    activeTurn: initialTurn,
    readerSerial: 0,
  }))
  const follow = useScrollFollow(state.followingTail, FOLLOW_THRESHOLD + 1)
  const [reading] = useState(() => new ChatReading(viewport, store, state, setState, follow))
  useLayoutEffect(() => { reading.setStore(store) }, [reading, store])
  useLayoutEffect(() => reading.bindFolds(), [reading])
  useLayoutEffect(() => () => { reading.dispose() }, [reading])
  return { reading, state }
}
