/**
 * Streams file metadata through one shared change feed. Only a Session address authorizes a Host lookup.
 * Subscribe using the Host's absolute path. Invalid addresses end the stream, but a failed stat can
 * recover on a later change or reconnect.
 * @see [Client file resources](../../README.md#client-file-resources)
 */
import type { ResourceProvider } from '@deepseek-ai/dsh-client-resources/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import {
  isAbsoluteWorkspacePath, listedWorkingDirectory, parseFileAddress, resolveWorkspacePath,
} from '@deepseek-ai/dsh-util-workspace-path'
import type { WorkspaceFileStat, WorkspaceLocation } from '../types.ts'
import type { ChangeFeed } from './change-feed.ts'
import type { WorkspaceFilesRemote } from './remote.ts'

/** The Session and location submitted to the Host. */
interface HostFile {
  readonly sessionId: SessionId
  /** The host and absolute path the Host receives. */
  readonly location: WorkspaceLocation
}

/** Session lookup surface used to resolve a legacy relative address against the Session's directory. */
interface SessionDirectoryLookup {
  binding(id: SessionId): {
    readonly session: {
      workingDirectory(): string | undefined
      readonly projections: { faceOf(name: string): { getSnapshot(): unknown } }
    }
  } | undefined
  readonly list: {
    getSnapshot(): {
      readonly byId: Readonly<Record<string, { cwd?: string; projectionValues?: { workingDirectory?: unknown } }>>
    }
  }
}

/** Location resolver applied before both the change watch and `stat` so they read the same target. */
export type WorkspaceLocationResolver = (sessionId: SessionId, location: WorkspaceLocation) => WorkspaceLocation

const identityLocation: WorkspaceLocationResolver = (_sessionId, location) => location

function sessionDirectoryLookup(value: unknown): SessionDirectoryLookup | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const binding = Reflect.get(value, 'binding')
  const list = Reflect.get(value, 'list')
  if (typeof binding !== 'function' || typeof list !== 'object' || list === null) return undefined
  if (typeof Reflect.get(list, 'getSnapshot') !== 'function') return undefined
  return value as SessionDirectoryLookup
}

/**
 * Local fork compatibility: DSH 0.4 requires absolute `location.path`, while older local plugins
 * still open `dsh-resource://file/session/<id>/<relative>` addresses. Resolve local relative paths
 * against the Session's current directory as alpha.1 did; addresses naming an explicit execution
 * host (`hostId`) or already absolute paths pass through unchanged.
 * @param sessionsValue - client `sessions` service (`ctx.get('sessions')`), if mounted.
 * @param sessionId - Session named by the address.
 * @param location - original location parsed from the address.
 * @returns location with an absolute path when it can be resolved.
 */
export function resolveLegacyRelativeLocation(
  sessionsValue: unknown,
  sessionId: SessionId,
  location: WorkspaceLocation,
): WorkspaceLocation {
  if (location.hostId !== undefined || isAbsoluteWorkspacePath(location.path)) return location
  const sessions = sessionDirectoryLookup(sessionsValue)
  if (sessions === undefined) return location
  const session = sessions.binding(sessionId)?.session
  const host = session?.projections.faceOf('workingDirectoryHost').getSnapshot()
  const hostCwd = typeof host === 'object' && host !== null ? Reflect.get(host, 'cwd') : undefined
  const cwd = (typeof hostCwd === 'string' && hostCwd !== '' ? hostCwd : undefined)
    ?? session?.workingDirectory()
    ?? listedWorkingDirectory(sessions.list.getSnapshot(), sessionId)
  if (cwd === undefined || cwd === '') return location
  return { ...location, path: resolveWorkspacePath(cwd, location.path) }
}

/**
 * Build the `file` provider over one Remote face and one change feed.
 * @param remote - the Remote face carrying `workspaceFiles.stat`.
 * @param changes - target-scoped change streams shared by file resources.
 * @param resolveLocation - optional resolver for legacy relative address paths.
 * @returns the provider to register into `ctx.resources`.
 */
export function createFileResourceProvider(
  remote: WorkspaceFilesRemote,
  changes: ChangeFeed,
  resolveLocation: WorkspaceLocationResolver = identityLocation,
): ResourceProvider<'file'> {
  return {
    protocol: 'file',
    async *open(address, { signal }): AsyncIterable<RemoteResult<WorkspaceFileStat>> {
      const resolved = resolve(address)
      if (!resolved.ok) {
        yield resolved
        return
      }
      const { sessionId } = resolved.value
      const location = resolveLocation(sessionId, resolved.value.location)
      // Queue changes delivered to this Client while stat is pending.
      const notices = changes.follow(sessionId, location, signal)
      const stat = (): Promise<RemoteResult<WorkspaceFileStat>> => remote.workspaceFiles.stat(sessionId, location, signal)
      // Read through a call: a plain `signal.aborted` is narrowed to `false` by
      // the first check and would read as always-false after the later awaits.
      const aborted = (): boolean => signal.aborted
      // Undefined while the last stat failed: the follow is on the address, not
      // on the file, so a write can still bring the file live.
      let current: WorkspaceFileStat | undefined
      try {
        if (!await notices.ready) {
          if (aborted()) return
          const result = await stat()
          if (!aborted()) yield result
          return
        }
        if (aborted()) return
        const first = await stat()
        if (aborted()) return
        if (first.ok) {
          notices.bind(first.value.absolutePath)
          current = first.value
          yield { ok: true, value: current }
        } else {
          yield first
        }
        for await (const notice of notices) {
          if (aborted()) return
          if (current === undefined) {
            // Still gone: nothing new to report.
            if (notice.kind === 'absent') continue
          } else if (notice.kind === 'changed') {
            // Frames report observations: holding this version already means the
            // consumer learns nothing new.
            if (notice.version === current.version) continue
          }
          // A Host notice may mean stale content.
          const again = await stat()
          if (aborted()) return
          if (!again.ok) {
            current = undefined
            yield again
            continue
          }
          notices.bind(again.value.absolutePath)
          current = again.value
          yield { ok: true, value: current }
        }
      } finally {
        notices.dispose()
      }
    },
  }
}

/**
 * Resolve one address to the Host call it stands for, or to the failure frame it earns.
 * @param address - the full address, scheme included.
 * @returns the Host file, or the `unsupported-address` / `unknown-workspace` failure.
 */
function resolve(address: string): RemoteResult<HostFile> {
  const parsed = parseFileAddress(address)
  if (parsed === undefined) return { ok: false, error: unsupportedAddress(address) }
  if (parsed.scope === 'session') {
    // The address is a string boundary: its id segment is the Session id it names.
    const sessionId = parsed.sessionId as SessionId
    const location: WorkspaceLocation = parsed.hostId === undefined
      ? { path: parsed.path }
      : { hostId: parsed.hostId, path: parsed.path }
    return { ok: true, value: { sessionId, location } }
  }
  return { ok: false, error: unknownWorkspace(address) }
}

/**
 * The failure frame's error for an address this provider does not serve.
 * @param address - the offending address.
 * @returns the typed error.
 */
function unsupportedAddress(address: string): RemoteError<'workspace-file/unsupported-address'> {
  return new RemoteError(
    'workspace-file/unsupported-address',
    `${address} is not a dsh-resource://file/session/<sessionId>/<path> or dsh-resource://file/absolute/<path> address`,
    { address },
  )
}

/**
 * The failure frame's error for an absolute address with no Session.
 * @param address - the offending address.
 * @returns the typed error.
 */
function unknownWorkspace(address: string): RemoteError<'workspace-file/unknown-workspace'> {
  return new RemoteError(
    'workspace-file/unknown-workspace',
    `${address} requires a dsh-resource://file/session/<sessionId>/<path> address`,
    { address },
  )
}
