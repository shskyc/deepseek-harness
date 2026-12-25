// An enclosing `[data-conversation-scroll]` owns scrolling when present;
// otherwise this view owns it. Each row subscribes to one stable node key.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  GroupKey, NodeKey, RenderEntry,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { InboxState } from '@deepseek-ai/dsh-agent/types'
import type { PendingSubmission } from '@deepseek-ai/dsh-api-session-controller/client'
import {
  Button, FenceCodeBlock, IconChevronDownOutlineRegular, MarkdownDelegateProvider, Modal,
  type MarkdownDelegateFenceInfo, type MarkdownMenuTarget,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { isAtOrOutside } from '../contract/group-tree.ts'
import type { ChatFlowHookContext, ChatViewSlotProps, OpenFileOptions } from '../contract/slots.ts'
import type { ChatSnapshot } from '../contract/snapshot.ts'
import { markdownLabels } from '../markdown-labels.ts'
import { TurnNavigator } from './TurnNavigator.tsx'
import { ChatAside } from './ChatAside.tsx'
import { mergeTurnRailItems } from './turn-rail-items.ts'
import { useTextInteraction } from './text-interaction.ts'
import { useChatScroll } from './use-chat-scroll.ts'
import {
  filterChatFlowByTurns, windowTurnsAround,
} from './visible-turns.ts'
import { fileMediaUrl, resolveWorkingDirectory, resolveWorkspacePath, sessionFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import css from './ChatView.module.css'

/** Host/OS refusal text for the file-open dialog; empty throws keep a locale fallback. */
function openFailureMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : String(error)
  return message === '' ? fallback : message
}

/**
 * Durable input identities suppress matching echoes in the same render.
 * The last input's Turn also distinguishes an empty opening control from
 * one whose human input or trigger notice is already present.
 */
function observedInputs(
  order: readonly string[],
  nodes: ChatSnapshot['nodes'],
): { readonly rpcIds: ReadonlySet<string>; readonly lastInputTurn: number | undefined } {
  const observed = new Set<string>()
  let lastInputTurn: number | undefined
  for (const key of order) {
    const node = nodes.get(key)
    if (node === undefined || !isAtOrOutside(node, 'input')) continue
    if (node.location.kind === 'turn' || node.location.kind === 'step') lastInputTurn = node.location.turn.turn
    const data: unknown = node.data
    const source = typeof data === 'object' && data !== null && 'source' in data ? data.source : undefined
    if (typeof source === 'object' && source !== null && 'kind' in source && source.kind === 'user'
      && 'rpcId' in source && typeof source.rpcId === 'string') observed.add(source.rpcId)
  }
  return { rpcIds: observed, lastInputTurn }
}

type PendingInput = PendingSubmission | InboxState['next-step'][number]

/** How long fold transitions stay enabled after a Turn stops running. */
const MOTION_TAIL_MS = 800

/**
 * The chat view slot entry: pure component over the composed props; each
 * ordered business Node crosses the keyed renderer seat.
 */
export function ChatView({
  useSession, useChat, useConversation, renderSlot,
  sessionId, openFile, openExternalLink, resolveFilePath, useContextMenu,
  loadOlder, consumeOlder, loadThrough, loadImage, inspectCall, inspectRequest, chatScroll, forkAt,
  usePresentation, useProjection, useInteractionIds, dispatchInteraction, t, fileDrag,
}: ChatViewSlotProps) {
  const { getTriggerProps } = useContextMenu()
  const getMarkdownTriggerProps = useCallback((target: MarkdownMenuTarget) => getTriggerProps(() => {
    switch (target.kind) {
      case 'file': return { kind: 'file', value: { sessionId, path: resolveFilePath(target.path),
        ...(target.line === undefined ? {} : { line: target.line }) } }
      case 'url': return { kind: 'url', value: { sessionId, url: target.url } }
      case 'image': return { kind: 'image', value: { sessionId, url: target.url,
        ...(target.name === undefined ? {} : { name: target.name }),
        ...(target.mediaType === undefined ? {} : { mediaType: target.mediaType }),
        ...(target.path === undefined ? {} : { path: resolveFilePath(target.path) }) } }
    }
  }), [getTriggerProps, resolveFilePath, sessionId])
  const rawOrder = useChat(s => s.order)
  const groupedEntries = useConversation(snapshot => snapshot.views.grouped('chat')?.entries)
  const grouped = useConversation(snapshot => snapshot.views.grouped('chat'))
  const nodeStore = useChat(s => s.nodes)
  const turnOfNode = useCallback((key: string): number | undefined => {
    const location = nodeStore.get(key)?.location
    return location?.kind === 'turn' || location?.kind === 'step' ? location.turn.turn : undefined
  }, [nodeStore])
  const turnOfGroup = useCallback((key: string): number | undefined => {
    const snapshot = grouped?.groupSource(key as GroupKey).getSnapshot()
    if (snapshot === undefined) return undefined
    const turn = (snapshot.data as { readonly turn?: unknown }).turn
    if (typeof turn === 'number') return turn
    const member = snapshot.members[0]?.key
    return member === undefined ? undefined : turnOfNode(member)
  }, [grouped, turnOfNode])
  const rawEntries = useMemo<readonly RenderEntry[]>(() => groupedEntries
    ?? rawOrder.map(key => ({ kind: 'node', key: key as NodeKey })), [groupedEntries, rawOrder])
  // A folded Conversation withholds inherited history: the Chat requests no older pages and shows no history control.
  const inheritedFolded = useConversation(snapshot => snapshot.inheritedHistoryFolded === true)
  const hasMore = useSession(s => s.hasMore) && !inheritedFolded
  const deferCompletedTurns = usePresentation(policy => policy.collapseTiming === 'next-input')
  const transcriptView = usePresentation(policy => policy.mode)
  const visibleTurnLimit = usePresentation(policy => policy.visibleTurnLimit)
  // The rail's items are accumulated in the Chat snapshot, so this selector is
  // both the data and its change signal: the array identity moves only when a
  // Turn enters, leaves, or changes its preview.
  const turnNavigationItems = useChat(s => s.navigation.items())
  // Host-computed whole-log outline; the merge is view-layer only (the
  // conversation snapshot never carries projection values). A folded
  // Conversation keeps the whole-log outline out: it points into the withheld history.
  const turnOutline = useProjection('turnOutline')
  const allRailItems = useMemo(
    () => mergeTurnRailItems(turnNavigationItems, inheritedFolded ? undefined : turnOutline),
    [turnNavigationItems, turnOutline, inheritedFolded],
  )
  const loadedTurns = useMemo(() => {
    const turns: number[] = []
    const seen = new Set<number>()
    for (const key of rawOrder) {
      const turn = turnOfNode(key)
      if (turn === undefined || seen.has(turn)) continue
      seen.add(turn)
      turns.push(turn)
    }
    return turns
  }, [rawOrder, turnOfNode])
  const allTurns = useMemo(() => {
    const turns = new Set(loadedTurns)
    for (const item of allRailItems) turns.add(item.turn)
    return [...turns].sort((left, right) => left - right)
  }, [loadedTurns, allRailItems])
  const latestLoadedTurn = loadedTurns.at(-1) ?? null
  const [turnWindow, setTurnWindow] = useState<{ readonly ready: boolean; readonly center: number | null }>({
    ready: false, center: null,
  })
  const effectiveCenter = turnWindow.center ?? latestLoadedTurn
  const visibleTurnSet = useMemo(() => !turnWindow.ready || effectiveCenter === null
    ? null
    : new Set(windowTurnsAround(allTurns, effectiveCenter, visibleTurnLimit)),
  [turnWindow.ready, effectiveCenter, allTurns, visibleTurnLimit])
  const visible = useMemo(() => visibleTurnSet === null
    ? { order: rawOrder, entries: rawEntries }
    : filterChatFlowByTurns({
      order: rawOrder, entries: rawEntries, turns: visibleTurnSet, turnOfNode, turnOfGroup,
    }), [rawOrder, rawEntries, visibleTurnSet, turnOfNode, turnOfGroup])
  const order = visible.order
  const entries = visible.entries
  const trimmedTurns = visibleTurnSet !== null && loadedTurns.some(turn => !visibleTurnSet.has(turn))
  const visibleNavigationItems = useMemo(() => visibleTurnSet === null
    ? turnNavigationItems
    : turnNavigationItems.filter(item => visibleTurnSet.has(item.turn)), [turnNavigationItems, visibleTurnSet])
  // Only the three windowed Turns count as loaded; every other known Turn stays an outline mark.
  const railItems = useMemo(
    () => mergeTurnRailItems(visibleNavigationItems, inheritedFolded ? undefined : turnOutline),
    [visibleNavigationItems, turnOutline, inheritedFolded],
  )
  const inbox = useProjection('inbox') as InboxState | undefined
  // Original project directory: path summaries display relative to it.
  const cwd = useSession(s => s.cwd)
  // The directory the Session works in now: a relative image target resolves from it, as a relative link does.
  const directory = resolveWorkingDirectory(useProjection('workingDirectory'), cwd)
  const fileImages = useMemo(() => ({
    fileDrag,
    resolve: (path: string) => fileMediaUrl(document.baseURI, resolveWorkspacePath(directory, path)),
    resourceAddress: (path: string) => sessionFileAddress(sessionId, resolveWorkspacePath(directory, path)),
    labels: {
      open: t('image.open'), loading: t('image.loading'), failed: t('image.failed'),
      dialog: t('image.dialog'), close: t('image.close'),
    },
  }), [directory, t, fileDrag, sessionId])
  const codeLabels = useMemo(() => markdownLabels(t).code, [t])
  // Every fence in the flow dispatches by language; the content is the plain
  // code block, so a language without a layer renders as code without diff rows.
  const renderCode = useCallback((fence: MarkdownDelegateFenceInfo) => renderSlot('conversation.chat.markdown.fence', fence, {
    entryKey: fence.lang,
    children: (
      <FenceCodeBlock lang={fence.lang} code={fence.code} streaming={fence.streaming} labels={codeLabels} diff={false} />
    ),
  }), [renderSlot, codeLabels])
  const running = useSession(s => s.running)
  // Fold transitions run while a Turn is live, while an input is pending, and briefly after settling.
  const [motionTail, setMotionTail] = useState(false)
  useEffect(() => {
    if (!deferCompletedTurns) {
      setMotionTail(false)
      return
    }
    if (running) {
      setMotionTail(true)
      return
    }
    const timer = setTimeout(() => { setMotionTail(false) }, MOTION_TAIL_MS)
    return () => { clearTimeout(timer) }
  }, [running, deferCompletedTurns])
  const openState = useSession(s => s.openState)
  const openError = useSession(s => s.openError)
  const loadingOlder = useSession(s => s.loadingOlder)
  const historyLoadStatus = useSession(s => s.historyLoadStatus)
  const historyWasPartial = useSession(s => s.historyWasPartial)
  const [fileOpenError, setFileOpenError] = useState<{ path: string; message: string } | null>(null)
  const [fileOpenBusy, setFileOpenBusy] = useState(false)
  // Close/retry must ignore a settlement that started before the latest
  // gesture; otherwise a cancelled in-flight refusal reopens the dialog.
  const fileOpenRequest = useRef(0)

  const requestOpenFile = useCallback((path: string, options?: OpenFileOptions) => {
    const id = ++fileOpenRequest.current
    setFileOpenBusy(true)
    void (options === undefined ? openFile(path) : openFile(path, options)).then(
      () => {
        if (id !== fileOpenRequest.current) return
        setFileOpenError(null)
        setFileOpenBusy(false)
      },
      (error: unknown) => {
        if (id !== fileOpenRequest.current) return
        setFileOpenError({
          path,
          message: openFailureMessage(
            error,
            t('fileOpen.unknown'),
          ),
        })
        setFileOpenBusy(false)
      },
    )
  }, [openFile, t])

  const closeFileOpenError = useCallback(() => {
    fileOpenRequest.current += 1
    setFileOpenError(null)
    setFileOpenBusy(false)
  }, [])

  const retryFileOpen = useCallback(() => {
    if (fileOpenError !== null) requestOpenFile(fileOpenError.path)
  }, [fileOpenError, requestOpenFile])

  const inboxSteering = useMemo(
    () => inbox?.['next-step'].filter(message => message.source.kind === 'user') ?? [],
    [inbox],
  )
  const pendingSubmissions = useSession(s => s.pendingSubmissions)
  // Submission echoes still awaiting their durable counterpart. `order` is the
  // recompute trigger: durable user material always arrives as an append, and
  // every append replaces the order array.
  const [visibleSubmissions, lastInputTurn] = useMemo(() => {
    if (pendingSubmissions.length === 0) return [pendingSubmissions, undefined] as const
    const observed = observedInputs(order, nodeStore)
    return [pendingSubmissions.filter(submission => (
      submission.placement !== 'queued' && !observed.rpcIds.has(submission.requestId)
    )), observed.lastInputTurn] as const
  }, [pendingSubmissions, order, nodeStore])
  const pendingInputs = useMemo(() => {
    const local = new Map(visibleSubmissions.map(submission => [submission.requestId, submission]))
    // Admitted local identities outlive their bubbles until the Inbox claim watermark.
    const localIds = new Set(pendingSubmissions.filter(submission => submission.placement !== 'queued')
      .map(submission => submission.requestId))
    const pending = inboxSteering.flatMap<PendingInput>((item) => {
      const source = item.source
      if (source.kind !== 'user' || !('rpcId' in source)) return [item]
      const submission = local.get(source.rpcId)
      if (submission === undefined) return localIds.has(source.rpcId) ? [] : [item]
      local.delete(source.rpcId)
      return [submission]
    })
    return [...pending, ...local.values()]
  }, [inboxSteering, pendingSubmissions, visibleSubmissions])
  const deferCollapse = deferCompletedTurns
    && !pendingInputs.some(item => 'requestId' in item && item.placement === 'transcript')

  const firstKey = order[0]
  const firstSeq = firstKey === undefined ? null : nodeStore.get(firstKey)?.anchorSeq ?? null
  const lastKey = order.at(-1) ?? null
  const latestSteering = pendingInputs.findLast(item => 'source' in item)
  const steeringId = latestSteering?.source.kind === 'user' && 'rpcId' in latestSteering.source
    ? latestSteering.source.rpcId : latestSteering?.id ?? null
  const scroll = useChatScroll({
    isOpen: openState === 'open',
    order, firstSeq, lastKey, running, loadingOlder, historyLoadStatus,
    hasMore: trimmedTurns ? false : hasMore, autoHistory: false, chatScroll,
    loadOlder, consumeOlder, loadThrough, deferCompletedTurns,
    lastIsUser: lastKey !== null && nodeStore.get(lastKey)?.kind === 'user',
    steeringId,
    submissionId: visibleSubmissions.at(-1)?.requestId ?? null,
    submissionSteers: visibleSubmissions.at(-1)?.placement === 'steering',
    loadedTurns: visibleNavigationItems,
    tailMounted: visibleTurnSet === null
      || (latestLoadedTurn !== null && visibleTurnSet.has(latestLoadedTurn)),
    transcriptView,
  })
  const currentTurn = scroll.followingTail
    ? (loadedTurns.length > 2 ? (latestLoadedTurn ?? scroll.activeTurn) : scroll.activeTurn)
    : (scroll.activeTurn ?? turnWindow.center)
  const loadingTurnRef = useRef<number | null>(null)
  const requestedTurnRef = useRef<string | null>(null)
  const pendingNavigateRef = useRef<number | null>(null)
  const lastWindowShiftRef = useRef<number | null>(null)
  const [loadingTurn, setLoadingTurn] = useState<number | null>(null)
  useLayoutEffect(() => {
    if (!scroll.initialized) return
    if (!turnWindow.ready) {
      setTurnWindow({ ready: true, center: scroll.activeTurn ?? latestLoadedTurn })
      return
    }
    if (pendingNavigateRef.current !== null) return
    if (scroll.followingTail) {
      if (latestLoadedTurn !== null && turnWindow.center !== latestLoadedTurn) {
        setTurnWindow({ ready: true, center: latestLoadedTurn })
      }
      return
    }
    const realActive = scroll.activeTurn
    const active = realActive ?? effectiveCenter
    const direction = scroll.readDirection ?? null
    if (active === null) return
    const list = scroll.listRef.current
    const scroller = list?.closest('[data-conversation-scroll]') ?? list ?? null
    const atTop = scroller !== null && scroller.scrollTop <= 0.5
    const atBottom = scroller !== null && scroller.scrollTop >= scroller.scrollHeight - scroller.clientHeight - 0.5
    // At the physical edges, slide the window so scrolling can continue. Loading older
    // outlined Turns stays owned by the loading effect; downward edge navigation advances
    // the current Turn once the wider window renders it.
    if (direction !== null && direction === 'previous' && atTop) {
      const around = windowTurnsAround(allTurns, effectiveCenter, visibleTurnLimit)
      const target = around[0]
      if (target !== undefined && target !== turnWindow.center) {
        const serial = scroll.readerSerial ?? 0
        if (lastWindowShiftRef.current === serial) return
        lastWindowShiftRef.current = serial
        scroll.rememberReadingAnchor()
        setTurnWindow({ ready: true, center: target })
      }
      return
    }
    if (direction !== null && direction === 'next' && atBottom) {
      const index = allTurns.indexOf(active)
      const edgeTarget = allTurns[index + 1]
      if (edgeTarget !== undefined && edgeTarget !== turnWindow.center) {
        const serial = scroll.readerSerial ?? 0
        if (lastWindowShiftRef.current === serial) return
        lastWindowShiftRef.current = serial
        pendingNavigateRef.current = edgeTarget
        setTurnWindow({ ready: true, center: edgeTarget })
        return
      }
    }
    if (realActive === null || turnWindow.center === realActive) return
    const targetActive = realActive
    const fitsViewport = scroller !== null && scroller.scrollHeight <= scroller.clientHeight + 0.5
    if (fitsViewport) {
      const serial = scroll.readerSerial ?? 0
      if (lastWindowShiftRef.current === serial) return
      lastWindowShiftRef.current = serial
    }
    scroll.rememberReadingAnchor()
    setTurnWindow({ ready: true, center: targetActive })
  }, [
    scroll.initialized, scroll.followingTail, scroll.activeTurn, scroll.readDirection, scroll.readerSerial,
    scroll.rememberReadingAnchor, scroll.listRef, turnWindow.ready, turnWindow.center, latestLoadedTurn, allTurns,
  ])
  useEffect(() => {
    if (!turnWindow.ready || loadingTurnRef.current !== null || !hasMore) return
    const active = currentTurn
    if (active === null || scroll.readDirection !== 'previous') return
    const around = windowTurnsAround(loadedTurns, effectiveCenter, visibleTurnLimit)
    const edgeTurn = around[0]
    if (edgeTurn === undefined) return
    const scroller = scroll.listRef.current?.closest('[data-conversation-scroll]') ?? null
    const atTop = scroller !== null && scroller.scrollTop <= 0.5
    if (active !== edgeTurn && !atTop) return
    if (loadedTurns.some(turn => turn < edgeTurn)) return
    const target = [...allRailItems].reverse().find(item => item.turn < edgeTurn)
    if (target === undefined) {
      const key = `${edgeTurn}:older-page`
      if (requestedTurnRef.current === key) return
      requestedTurnRef.current = key
      scroll.requestOlderWindow()
      return
    }
    if (target.anchor.kind !== 'unloaded') return
    const key = `${edgeTurn}:${target.turn}`
    if (requestedTurnRef.current === key) return
    requestedTurnRef.current = key
    loadingTurnRef.current = target.turn
    setLoadingTurn(target.turn)
    let request: Promise<void>
    try {
      request = loadThrough(target.anchor.seq)
    } catch {
      request = Promise.resolve()
    }
    void Promise.resolve(request).finally(() => {
      if (loadingTurnRef.current !== target.turn) return
      loadingTurnRef.current = null
      setLoadingTurn(null)
    })
  }, [
    turnWindow.ready, currentTurn, scroll.readDirection, scroll.atTop, scroll.atBottom,
    effectiveCenter, loadedTurns, allTurns, allRailItems, loadThrough, hasMore, loadingTurn,
    scroll.requestOlderWindow, scroll.listRef, visibleTurnLimit,
  ])
  useLayoutEffect(() => {
    const turn = pendingNavigateRef.current
    if (turn === null || visibleTurnSet === null || !visibleTurnSet.has(turn)) return
    const item = allRailItems.find(candidate => candidate.turn === turn)
    if (item === undefined) return
    pendingNavigateRef.current = null
    scroll.navigateToTurn(item)
  }, [visibleTurnSet, allRailItems, scroll.navigateToTurn])
  const navigateRailItem = useCallback((item: Parameters<typeof scroll.navigateToTurn>[0]) => {
    lastWindowShiftRef.current = null
    if (visibleTurnSet?.has(item.turn) === true) {
      // A rail jump is an explicit navigation: make the clicked Turn current and centered.
      setTurnWindow({ ready: true, center: item.turn })
      scroll.navigateToTurn(item)
    } else {
      pendingNavigateRef.current = item.turn
      setTurnWindow({ ready: true, center: item.turn })
    }
  }, [visibleTurnSet, scroll.navigateToTurn])
  const { listRef } = scroll
  const focusTranscript = useCallback(() => { listRef.current?.focus({ preventScroll: true }) }, [listRef])
  const interactionSurfaceRef = useRef<HTMLDivElement>(null)
  const interactionIds = useInteractionIds(ids => ids)
  const textInteraction = useTextInteraction(scroll.columnRef, interactionSurfaceRef, dispatchInteraction, interactionIds)
  const flowContext = useMemo<ChatFlowHookContext>(() => ({ motion: scroll.motion }), [scroll.motion])

  // Mirror the scroll behaviours this view requests onto the enclosing
  // scrollport as direct attributes, so ConversationRoot's rules no longer
  // need :has() over a subtree the composer mutates on every keystroke.
  useEffect(() => {
    const scrollBody = listRef.current?.closest('[data-conversation-scroll]')
    if (!(scrollBody instanceof HTMLElement)) return
    scrollBody.setAttribute('data-conversation-overscroll', 'none')
    return () => { scrollBody.removeAttribute('data-conversation-overscroll') }
  }, [listRef])

  useEffect(() => {
    const scrollBody = listRef.current?.closest('[data-conversation-scroll]')
    if (!(scrollBody instanceof HTMLElement)) return
    if (scroll.followingTail) scrollBody.setAttribute('data-conversation-scroll-anchor', 'none')
    else scrollBody.removeAttribute('data-conversation-scroll-anchor')
  }, [listRef, scroll.followingTail])

  return (
    <div className={css.frame}>
      {scroll.initialized && (
        <TurnNavigator
          items={railItems}
          activeTurn={currentTurn}
          windowTurns={visibleTurnSet}
          busyTurn={scroll.busyTurn ?? loadingTurn}
          onNavigate={navigateRailItem}
          onHiddenBlur={focusTranscript}
          t={t}
        />
      )}
      <ChatAside renderSlot={renderSlot} />
      <div className={css.root} data-chat-following-tail={scroll.followingTail ? '' : undefined}
        data-conversation-overscroll="none" data-conversation-scroll-anchor={scroll.followingTail ? 'none' : undefined}>
        <div ref={listRef} className={css.scroll} tabIndex={-1}>
          <div ref={scroll.columnRef} className={css.column} data-chat-flow=""
            data-chat-motion={deferCompletedTurns && scroll.initialized
              && (running || motionTail || pendingInputs.length > 0) ? '' : undefined}>
            {openState === 'loading' && <div className={css.hint}>{t('chat.loadingHistory')}</div>}
            {openState === 'error' && openError !== null && (
              <div className={css.openError}>
                {t('chat.loadError', { message: openError.message, code: openError.code })}
              </div>
            )}
            {!inheritedFolded && !trimmedTurns && (hasMore || historyWasPartial) && (
              <div className={css.older} ref={scroll.historyEdgeRef} data-chat-history={historyLoadStatus}>
                <button type="button" disabled={!hasMore}
                  onClick={scroll.loadEarlier}>
                  {([
                    ['more', t('chat.loadOlder')],
                    ['loading', t('chat.loadingOlder')],
                    ['processing', t('chat.processingOlder')],
                    ['error', t('chat.retryOlder')],
                    ['start', t('chat.historyStart')],
                  ] as const).map(([state, label]) => {
                    const current = !hasMore ? 'start' : loadingOlder ? 'loading'
                      : historyLoadStatus === 'error' ? 'error'
                        : scroll.historyInputHeld ? 'more'
                          : scroll.historyProcessing ? 'processing' : 'more'
                    return <span key={state} aria-hidden={state !== current}
                      className={state === current ? undefined : css.historyHidden}>{label}</span>
                  })}
                </button>
              </div>
            )}
            <MarkdownDelegateProvider
              getTriggerProps={getMarkdownTriggerProps}
              openFile={requestOpenFile}
              openExternalLink={openExternalLink}
              fileImages={fileImages}
              renderCode={renderCode}
            >
              {renderSlot('conversation.chat.flow', {
                entries, pendingInputs, lastInputTurn, deferCollapse,
                cwd, openFile: requestOpenFile, inspectCall, inspectRequest, forkAt, loadImage,
              }, { hookContext: flowContext })}
            </MarkdownDelegateProvider>
            <div ref={interactionSurfaceRef} className={css.textInteraction} data-text-interaction-surface=""
              aria-hidden={textInteraction.active === null}>
              {textInteraction.active !== null && renderSlot('conversation.chat.text-interaction', {
                trigger: textInteraction.active.trigger, readText: textInteraction.readText,
                dismiss: textInteraction.dismiss, clearSelection: textInteraction.clearSelection,
              }, { entryKey: textInteraction.active.id })}
            </div>
            {/* No pending placeholders: questions (ui-user-questions) and approvals
                (ApprovalPanel) both take over the composer, so a flow card would
                double-render the same wait. */}
          </div>
          {/* Fold room is reclaimed by viewport scroll, content-growth, and display-mode policies. */}
          <div className={css.turnSpacer} data-chat-turn-spacer aria-hidden="true" />
        </div>
      </div>
      {!scroll.followingTail && (
        <div className={css.toBottomSlot}>
          <button
            type="button"
            className={css.toBottom}
            aria-label={t('chat.toBottom')}
            onClick={scroll.returnToBottom}
          >
            <IconChevronDownOutlineRegular size={16} />
          </button>
        </div>
      )}
      {fileOpenError !== null && (
        <FileOpenErrorDialog
          message={fileOpenError.message}
          busy={fileOpenBusy}
          onClose={closeFileOpenError}
          onRetry={retryFileOpen}
          t={t}
        />
      )}
    </div>
  )
}

/** In-page Host open-path refusal: the wire reason plus a retry of the same path. */
function FileOpenErrorDialog({
  message, busy, onClose, onRetry, t,
}: {
  message: string
  busy: boolean
  onClose: () => void
  onRetry: () => void
  t: ChatViewSlotProps['t']
}) {
  return (
    <Modal
      open
      onClose={onClose}
      closeLabel={t('close')}
      title={t('fileOpen.title')}
      description={message}
      footer={(
        <>
          <Button variant="outline" className={css.modalAction} onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" className={css.modalAction} disabled={busy} onClick={onRetry}>{t('retry')}</Button>
        </>
      )}
    />
  )
}
