/**
 * The startup splash: a small progress strip in the bottom-right corner of the
 * work area, shown as early as the application can draw a window and dismissed
 * once the workspace is up.
 *
 * It carries no session, no preload, and no IPC surface: the only thing it can
 * do is paint a number the Host already finished, which keeps a cosmetic window
 * out of the security and lifecycle story of the real one.
 */

import { join } from 'node:path'
import { app, BrowserWindow, screen } from 'electron'

/** Strip width in device-independent pixels. */
const STRIP_WIDTH = 300
/** Strip height in device-independent pixels. */
const STRIP_HEIGHT = 76
/** Transparent margin around the strip, so its cast shadow has room to fall.
 *
 * Must equal the body padding in `renderer/splash.css`: the strip casts
 * `0 12px 30px`, so a smaller margin would clip the shadow into a hard edge. */
const SHADOW_MARGIN = 32
/** Gap between the visible strip and the work area's bottom-right corner. */
const SCREEN_INSET = 24
/** How long the strip takes to fade once the workspace is ready. */
const FADE_MS = 380

/** The splash as the launcher sees it: report progress, then dismiss. */
export interface DesktopSplash {
  /** Report one milestone in 0..1; values never move the bar backwards. */
  setProgress(value: number): void
  /** Fill the bar, fade the strip, and destroy the window. */
  close(): void
}

/**
 * Open the splash window. A failure here is cosmetic and must never stop the
 * launch, so every step degrades to a no-op handle.
 * @returns the splash handle; its methods are safe after the window is gone.
 */
export function openSplashWindow(): DesktopSplash {
  let window: BrowserWindow | undefined
  let ready = false
  let closed = false
  let pending = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  const evaluate = (script: string): void => {
    if (window === undefined || window.isDestroyed()) return
    // The document may still be parsing; `executeJavaScript` would reject and
    // the milestone would be lost, so failures are dropped by design.
    void window.webContents.executeJavaScript(script, true).catch(() => undefined)
  }

  const width = STRIP_WIDTH + SHADOW_MARGIN * 2
  const height = STRIP_HEIGHT + SHADOW_MARGIN * 2
  // The work area already excludes the taskbar, so the strip never lands on it.
  const area = screen.getPrimaryDisplay().workArea

  try {
    window = new BrowserWindow({
      width,
      height,
      // The transparent margin is padding, not part of the card: place the
      // window so the CARD's edge, not the window's, sits SCREEN_INSET from the
      // work area corner.
      x: Math.round(area.x + area.width - STRIP_WIDTH - SHADOW_MARGIN - SCREEN_INSET),
      y: Math.round(area.y + area.height - STRIP_HEIGHT - SHADOW_MARGIN - SCREEN_INSET),
      useContentSize: true,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      focusable: false,
      // The strip draws its own shadow; a native one would be a rectangle around
      // the transparent window.
      hasShadow: false,
      title: 'DeepSeek Harness',
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        devTools: false,
        spellcheck: false,
      },
    })
  } catch (error) {
    console.error('desktop splash: could not create the window', error)
    return { setProgress: () => {}, close: () => {} }
  }

  const shown = window
  // Above ordinary windows but below dialogs the launcher may open later.
  shown.setAlwaysOnTop(true, 'floating')

  const reveal = (): void => {
    if (ready || closed || shown.isDestroyed()) return
    ready = true
    if (pending > 0) evaluate(`window.__dshSplashProgress && window.__dshSplashProgress(${pending})`)
    if (!shown.isDestroyed()) {
      shown.showInactive()
      shown.moveTop()
    }
  }

  shown.once('ready-to-show', reveal)
  // `ready-to-show` can be skipped for a transparent window on some platforms;
  // the load event is the fallback that still gets the strip on screen.
  shown.webContents.once('did-finish-load', reveal)
  // Never keep a dead splash in the window list.
  shown.once('closed', () => { closed = true })

  void shown.loadFile(join(app.getAppPath(), 'renderer', 'splash.html')).catch((error: unknown) => {
    console.error('desktop splash: could not load the strip', error)
    if (!shown.isDestroyed()) shown.destroy()
  })

  return {
    setProgress(value: number): void {
      if (closed || !Number.isFinite(value)) return
      const next = Math.max(0, Math.min(1, value))
      if (next <= pending) return
      pending = next
      if (ready) evaluate(`window.__dshSplashProgress && window.__dshSplashProgress(${next})`)
    },
    close(): void {
      if (closed || timer !== undefined) return
      pending = 1
      if (ready) evaluate('window.__dshSplashComplete && window.__dshSplashComplete()')
      timer = setTimeout(() => {
        timer = undefined
        closed = true
        if (!shown.isDestroyed()) shown.destroy()
      }, FADE_MS)
    },
  }
}
