// services/analytics.js — Pluggable product analytics (PostHog). Mirrors the
// no-op-until-configured pattern already used for AI_PROVIDER/EMAIL_PROVIDER
// on the backend: VITE_POSTHOG_KEY unset means every call below is a no-op
// and the app behaves identically to before this existed.
import posthog from 'posthog-js'

// Trimmed because a stray newline pasted into the Vercel env var silently
// produced an invalid token and every event was rejected.
const KEY  = import.meta.env.VITE_POSTHOG_KEY?.trim()
// Production goes through a same-origin proxy (/cmz, rewritten to PostHog in
// vercel.json) so ad blockers that block *.posthog.com don't drop events.
// The Vite dev server has no such rewrite, so dev talks to PostHog directly.
const HOST = import.meta.env.VITE_POSTHOG_HOST?.trim()
  || (import.meta.env.PROD ? '/cmz' : 'https://us.i.posthog.com')

let initialized = false

export function init() {
  if (!KEY || initialized) return
  posthog.init(KEY, {
    api_host: HOST,
    // Needed once api_host is a proxy, so toolbar/replay links still
    // point at the PostHog app rather than at /cmz.
    ui_host: 'https://us.posthog.com',
    // Route changes are captured explicitly (see RouteTracker in main.jsx) —
    // this SPA never does a full page load between routes, so PostHog's own
    // autocapture pageview (which fires once, on script load) would miss
    // every navigation after the first.
    capture_pageview: false,
    // Defaults to "if_capture_pageview", which the line above turns off —
    // without it there's no time-on-page or scroll depth for visitors who
    // leave after one page. Manual $pageview captures still feed it.
    capture_pageleave: true,
    // Session replay is started explicitly, never on by default: after
    // login (contexts/AuthContext.jsx), on entering the planner funnel, and
    // for visitors arriving from a tagged ad link (RouteTracker in main.jsx).
    disable_session_recording: true,
    session_recording: {
      maskAllInputs: true,
    },
  })
  initialized = true
}

export function capture(event, properties = {}) {
  if (!initialized) return
  posthog.capture(event, properties)
}

export function identify(user) {
  if (!initialized || !user) return
  posthog.identify(String(user.id), { email: user.email, name: user.name })
}

export function reset() {
  if (!initialized) return
  posthog.stopSessionRecording()
  posthog.reset()
}

export function startSessionRecording() {
  if (!initialized) return
  posthog.startSessionRecording()
}
