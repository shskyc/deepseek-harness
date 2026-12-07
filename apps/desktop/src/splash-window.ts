/**
 * The startup splash: one golden-ratio card of liquid glass, shown as early as
 * the application can draw a window and dismissed once the workspace is up.
 *
 * It carries no session, no preload, and no IPC surface: the only thing it can
 * do is paint a number the Host already finished, which keeps a cosmetic window
 * out of the security and lifecycle story of the real one.
 */

import { join } from 'node:path'
import { app, BrowserWindow } from 'electron'

/** Golden ratio: the card's width divided by its height. */
const PHI = 1.618_033_988_749_895
/** Card width in device-independent pixels; the height follows from PHI. */
const CARD_WIDTH = 720
const CARD_HEIGHT = Math.round(CARD_WIDTH / PHI)
/** Transparent margin around the card, so its cast shadow has room to fall.
 *
 * Sized from the shadow itself, not by eye: the card casts `0 30px 68px`, so the
 * shadow reaches ~98px below the card and ~68px to each side. The old 24px
 * margin clipped it, which on a LIGHT desktop backdrop showed up as a hard cut
 * along the window edge. 104px leaves a few pixels of fully-faded slack.
 * `renderer/splash.css` pads the body by the same number. */
const SHADOW_MARGIN = 104
/** How long the card takes to fade once the workspace is ready. */
const FADE_MS = 420

/** The splash as the launcher sees it: report progress, then dismiss. */
export interface DesktopSplash {
  /** Report one milestone in 0..1; values never move the bar backwards. */
  setProgress(value: number): void
  /** Fill the bar, fade the card, and destroy the window. */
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

  try {
    window = new BrowserWindow({
      width: CARD_WIDTH + SHADOW_MARGIN * 2,
      height: CARD_HEIGHT + SHADOW_MARGIN * 2,
      useContentSize: true,
      center: true,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      resizable: false,
      movable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      // The card draws its own shadow; a native one would be a rectangle around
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
      shown.show()
      shown.moveTop()
    }
  }

  shown.once('ready-to-show', reveal)
  // `ready-to-show` can be skipped for a transparent window on some platforms;
  // the load event is the fallback that still gets the card on screen.
  shown.webContents.once('did-finish-load', reveal)
  // Never keep a dead splash in the window list.
  shown.once('closed', () => { closed = true })

  void shown.loadFile(join(app.getAppPath(), 'renderer', 'splash.html')).catch((error: unknown) => {
    console.error('desktop splash: could not load the card', error)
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
