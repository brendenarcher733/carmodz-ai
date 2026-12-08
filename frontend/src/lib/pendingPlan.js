/* ─── Pending plan — a generated preview not yet saved to an account ───
   The anonymous preview is one-per-browser (cm_preview_used, set the moment
   a plan generates) and is shown only behind the account gate
   (pages/PlanPreview.jsx). Without this, a visitor who left the gate could
   never see the plan they generated: their next attempt hit "You've used
   your free plan". So the plan, plus the planner input the gate's save
   needs, is kept here until it's saved to an account; returning to the
   planner (or a refreshed /plan/preview) goes straight back to the gate.

   try/catch everywhere: private browsing can block storage, and this must
   degrade to "no pending plan", never break the page. */

const KEY = 'cm_pending_plan'
// A plan this stale is unlikely to be what the visitor wants back.
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

export function savePendingPlan({ plan, buildInput, vehicle }) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ plan, buildInput, vehicle, savedAt: Date.now() }))
  } catch { /* storage unavailable — the gate still works for this visit */ }
}

/** Returns { plan, buildInput, vehicle } or null. */
export function getPendingPlan() {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (!parsed?.plan || !parsed?.buildInput) return null
    if (Date.now() - (parsed.savedAt || 0) > MAX_AGE_MS) {
      localStorage.removeItem(KEY)
      return null
    }
    return { plan: parsed.plan, buildInput: parsed.buildInput, vehicle: parsed.vehicle }
  } catch {
    return null
  }
}

// Once the magic link is sent, the plan lives in the visitor's inbox and
// server-side — the browser copy is dropped (or it would resurface on every
// visit, even after they'd opened the link in another browser). This keeps
// just the address, so a return visit can say where the plan went.
const LINK_SENT_KEY = 'cm_plan_link_sent'

export function markPlanLinkSent(email) {
  clearPendingPlan()
  try { localStorage.setItem(LINK_SENT_KEY, JSON.stringify({ email, sentAt: Date.now() })) } catch { /* optional */ }
}

/** The address the plan link was last sent to (within MAX_AGE_MS), or null. */
export function getPlanLinkSent() {
  try {
    const parsed = JSON.parse(localStorage.getItem(LINK_SENT_KEY) || 'null')
    if (!parsed?.email || Date.now() - (parsed.sentAt || 0) > MAX_AGE_MS) return null
    return parsed.email
  } catch {
    return null
  }
}

export function clearPlanLinkSent() {
  try { localStorage.removeItem(LINK_SENT_KEY) } catch { /* nothing to clear */ }
}

export function clearPendingPlan() {
  try {
    localStorage.removeItem(KEY)
  } catch { /* nothing to clear */ }
}
