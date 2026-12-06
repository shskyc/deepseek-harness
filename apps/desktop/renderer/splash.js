/*
 * Splash driver.
 *
 * The Host reports real milestones; this file only eases the fill toward the
 * last number it was given, so the bar never jumps and never claims more than
 * the Host actually finished. The travelling highlight is what says "still
 * working" while a milestone is pending.
 */

(function () {
  'use strict'

  var root = document.documentElement
  var card = document.getElementById('card')
  var track = document.getElementById('track')

  /** Highest value the Host has reported, 0..1. */
  var target = 0
  /** What is currently painted, eased toward `target`. */
  var shown = 0
  var frame = 0
  var complete = false

  function paint() {
    frame = 0
    if (shown < target) {
      // Ease out: fast at first, then settle, so a long step still feels alive.
      var delta = target - shown
      shown += Math.max(delta * 0.18, Math.min(delta, 0.004))
      if (target - shown < 0.0008) shown = target
    }
    root.style.setProperty('--p', shown.toFixed(4))
    if (track !== null) track.setAttribute('aria-valuenow', String(Math.round(shown * 100)))
    if (shown < target) schedule()
  }

  function schedule() {
    if (frame !== 0) return
    frame = window.requestAnimationFrame(paint)
  }

  /** Report a milestone: 0..1, monotonic. */
  window.__dshSplashProgress = function (value) {
    if (complete) return
    var next = Number(value)
    if (!isFinite(next)) return
    next = Math.max(0, Math.min(1, next))
    if (next <= target) return
    target = next
    schedule()
  }

  /** Finish: fill the groove, then fade the whole card out. */
  window.__dshSplashComplete = function () {
    if (complete) return
    complete = true
    target = 1
    schedule()
    window.setTimeout(function () {
      if (card !== null) card.setAttribute('data-complete', 'true')
    }, 260)
  }

  // A first paint at zero, so the groove is visible before any milestone lands.
  root.style.setProperty('--p', '0')
})()
