// services/api.js — All API calls centralized here
import axios from 'axios'

const api = axios.create({
  baseURL: import.meta.env.VITE_API_URL || '',
  timeout: 15000,
  headers: { 'Content-Type': 'application/json' },
  // Required for the refresh_token cookie (routers/auth.py) to actually be
  // sent/received cross-origin — without this, every request silently drops
  // the cookie regardless of what the backend sets.
  withCredentials: true,
})

// Attach the access token to every request if present.
api.interceptors.request.use(config => {
  const token = localStorage.getItem('cm_token')
  if (token) config.headers.Authorization = `Bearer ${token}`
  return config
})

/* FastAPI's validation errors (422) come back as `detail: [{msg, loc, ...}]`,
   not a plain string like every other error here — rendering that shape
   directly produces "[object Object]"-style garbage in the UI. Flatten it
   into one readable sentence instead. */
function extractErrorMessage(err) {
  const detail = err.response?.data?.detail
  if (typeof detail === 'string') return detail
  if (Array.isArray(detail)) {
    const msg = detail
      .map(d => (d.msg || '').replace(/^Value error,\s*/, ''))
      .filter(Boolean)
      .join(' ')
    return msg || 'Please check your input and try again.'
  }
  if (err.response) return 'Something went wrong. Please try again.'
  return "Can't reach the server right now — check your connection and try again."
}

// Concurrent 401s (e.g. several requests fired around the same time as the
// access token expires) should trigger exactly one /refresh call, not one
// per request — every caller awaits the same in-flight promise.
let refreshPromise = null

// Exported so AuthContext can reuse the exact same read/write logic for
// explicit login instead of a second, driftable copy of it.
export function persistSession(data) {
  localStorage.setItem('cm_token', data.access_token)
  localStorage.setItem('cm_csrf',  data.csrf_token)
  localStorage.setItem('cm_user',  JSON.stringify(data.user))
}

export function clearSession() {
  localStorage.removeItem('cm_token')
  localStorage.removeItem('cm_csrf')
  localStorage.removeItem('cm_user')
}

api.interceptors.response.use(
  res => res.data,
  async err => {
    const original = err.config
    const isAuthEndpoint = /\/api\/auth\/(login|refresh)$/.test(original?.url || '')

    // Silent refresh-and-retry, once, for anything that isn't itself part
    // of the login/refresh flow (retrying a failed /refresh with another
    // /refresh would just recurse into the same failure).
    if (err.response?.status === 401 && !original._retried && !isAuthEndpoint && localStorage.getItem('cm_token')) {
      original._retried = true
      try {
        if (!refreshPromise) {
          refreshPromise = authApi.refresh().finally(() => { refreshPromise = null })
        }
        const data = await refreshPromise
        persistSession(data)
        original.headers.Authorization = `Bearer ${data.access_token}`
        return api(original)
      } catch {
        clearSession()
        if (!location.pathname.startsWith('/login')) location.assign('/login')
        return Promise.reject(new Error('Your session expired — please sign in again.'))
      }
    }

    // A 401 that reaches here is either the refresh call itself failing, or
    // a second failure right after an already-attempted retry — either way
    // the session is genuinely gone.
    if (err.response?.status === 401 && localStorage.getItem('cm_token')) {
      clearSession()
      if (!location.pathname.startsWith('/login')) location.assign('/login')
    }

    // .status preserved so callers that need to distinguish error types
    // (e.g. a 403 build-limit hit vs. any other failure) don't have to
    // fragile-match on message text — existing .message-only consumers are
    // unaffected.
    const error = new Error(extractErrorMessage(err))
    error.status = err.response?.status
    return Promise.reject(error)
  }
)

// Anonymous planner — runs the full AI/mock plan inline, nothing is saved.
// Can take 25-60s on the AI path, so this call gets its own longer timeout.
export const plansApi = {
  preview: (data) => api.post('/api/plans/preview', data, { timeout: 120000 }),
  // "Email me this plan" — no account involved. The plan sent is whatever
  // the caller already has in memory (an anonymous preview is never
  // persisted, so there's nothing to look up by ID).
  email: (email, plan) => api.post('/api/plans/email', { email, plan }),
}

export const buildsApi = {
  // create now returns near-instantly (status='pending') — recommendation
  // generation happens async on a worker. No more 90s timeout override;
  // the old one existed specifically to survive the blocking Claude call
  // this endpoint used to make inline.
  create:          (data) => api.post('/api/builds/', data),
  // Saves an anonymous preview plan the visitor already saw — no regeneration.
  fromPreview:     (build, plan) => api.post('/api/builds/from-preview', { build, plan }),
  list:            ()     => api.get('/api/builds/'),
  get:             (id)   => api.get(`/api/builds/${id}`),
  getStatus:       (id)   => api.get(`/api/builds/${id}/status`),
  getPlan:         (id)   => api.get(`/api/builds/${id}/plan`),
  retry:           (id)   => api.post(`/api/builds/${id}/retry`),
  delete:          (id)   => api.delete(`/api/builds/${id}`),
  toggleFavourite: (id)   => api.patch(`/api/builds/${id}/favourite`),
  stats:           ()     => api.get('/api/builds/stats'),
  completeMod: (buildId, recId, body) =>
    api.patch(`/api/builds/${buildId}/recommendations/${recId}/complete`, body),
}

export const advisorApi = {
  chat: (message, sessionId, vehicle = null, buildId = null) =>
    api.post('/api/mod-advisor/chat', {
      message,
      session_id: sessionId,
      vehicle,
      build_id: buildId,
    }),
  quickRecs: (payload) => api.post('/api/mod-advisor/quick-recs', payload),

  // Streaming variant of chat — uses raw fetch + ReadableStream rather than
  // axios (which buffers the whole response body) or EventSource (which
  // can't send a POST body or an Authorization header, both required here).
  // Calls onToken per text chunk as it arrives, onDone once with the final
  // suggestion chips, onError if the request itself fails.
  streamChat: async (message, sessionId, vehicle, buildId, { onToken, onDone, onError }) => {
    const token = localStorage.getItem('cm_token')
    const baseURL = import.meta.env.VITE_API_URL || ''
    try {
      const res = await fetch(`${baseURL}/api/mod-advisor/chat/stream`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ message, session_id: sessionId, vehicle, build_id: buildId }),
      })
      if (!res.ok || !res.body) {
        // Surface the real backend message (e.g. a free-plan daily-limit
        // 403) instead of a generic "request failed" — without this, a
        // user who hits their cap sees nothing that tells them why.
        let detail = null
        try { detail = (await res.json())?.detail } catch { /* body wasn't JSON */ }
        throw new Error(typeof detail === 'string' ? detail : `Request failed with status ${res.status}`)
      }

      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''

      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })

        let idx
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, idx).trim()
          buffer = buffer.slice(idx + 2)
          if (!frame.startsWith('data:')) continue
          const payload = JSON.parse(frame.slice(5).trim())
          if (payload.type === 'token') onToken(payload.text)
          else if (payload.type === 'done') onDone(payload.suggestions)
        }
      }
    } catch (err) {
      onError(err)
    }
  },
}

export const authApi = {
  login: (email, password) =>
    api.post('/api/auth/login', { email, password }),
  signup: (name, email, password) =>
    api.post('/api/auth/signup', { name, email, password }),
  me: () => api.get('/api/auth/me'),
  // Passwordless: emails a sign-in link. build+plan (optional) is the
  // anonymous preview to save into the garage when the link is opened.
  requestMagicLink: (email, build, plan) =>
    api.post('/api/auth/magic-link', { email, build, plan }),
  verifyMagicLink: (token) => api.post('/api/auth/magic-link/verify', { token }),

  // refresh_token itself travels as an httpOnly cookie the browser attaches
  // automatically (hence withCredentials above) — these two calls just need
  // to prove they're legitimate via the CSRF token issued alongside it.
  refresh: () =>
    api.post('/api/auth/refresh', {}, {
      headers: { 'X-CSRF-Token': localStorage.getItem('cm_csrf') || '' },
    }),
  logout: () =>
    api.post('/api/auth/logout', {}, {
      headers: { 'X-CSRF-Token': localStorage.getItem('cm_csrf') || '' },
    }),

  forgotPassword:     (email)              => api.post('/api/auth/forgot-password', { email }),
  resetPassword:      (token, newPassword) => api.post('/api/auth/reset-password', { token, new_password: newPassword }),
  verifyEmail:        (token)              => api.post('/api/auth/verify-email', { token }),
  resendVerification: ()                   => api.post('/api/auth/resend-verification'),
}

export const guidesApi = {
  // On-demand only — never called as part of initial plan generation.
  // Stateless: no build/recommendation ID involved, works identically for
  // an anonymous preview mod or a saved build's mod.
  generate: (payload) => api.post('/api/guides/', payload),
}

export const shopsApi = {
  // ZIP-based nearby-shop location search — a distinct feature from
  // ShopLinks' online-retailer links (see lib/retailers.js). Always
  // resolves to a 200 with a `status` field ("ok" | "not_configured" |
  // "no_results" | "error") rather than throwing on the common "this
  // deployment has no location provider configured" case — see
  // components/ui/NearbyShopsPanel.jsx for how each status renders.
  nearby: (zipCode, category) => api.post('/api/shops/nearby', { zip_code: zipCode, category }),
}

export const vehiclesApi = {
  getMakes:  ()           => api.get('/api/vehicles/makes'),
  getModels: (make)       => api.get(`/api/vehicles/makes/${encodeURIComponent(make)}/models`),
  lookup:    (make, model, year) =>
    api.get('/api/vehicles/lookup', { params: { make, model, year } }),
  // "My vehicle isn't listed" — a plain capture (email + what they typed),
  // no plan generated. See pages/Planner.jsx's VehicleSelector.
  joinWaitlist: (email, make, model) => api.post('/api/vehicles/waitlist', { email, make, model }),
}

export const adminApi = {
  stats:           ()     => api.get('/api/admin/stats'),
  users:           (params = {}) => api.get('/api/admin/users', { params }),
  popularVehicles: ()     => api.get('/api/admin/popular-vehicles'),
  traffic:         (days = 30) => api.get('/api/admin/analytics/traffic', { params: { days } }),
}

export const billingApi = {
  usage:    () => api.get('/api/billing/usage'),
  checkout: () => api.post('/api/billing/checkout'),
  portal:   () => api.post('/api/billing/portal'),
}

export const healthApi = {
  check: () => api.get('/health'),
}
