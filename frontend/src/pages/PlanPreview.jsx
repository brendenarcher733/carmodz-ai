import { useEffect, useState } from 'react'
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom'
import { useAuth } from '../contexts/AuthContext'
import UpgradePromptModal from '../components/UpgradePromptModal'
import { Card } from '../components/ui/Card'
import { Button } from '../components/ui/Button'
import { ModCard } from '../components/ui/ModCard'
import * as analytics from '../services/analytics'
import { saveLocalPlan, getLocalPlan } from '../lib/savedPlan'
import { clearPendingPlan, getPendingPlan } from '../lib/pendingPlan'
import { buildsApi, plansApi } from '../services/api'

/* ─── "Email me this plan" — a lightweight lead capture, not an account.
   Sits as its own inline card directly under the plan output (the mods
   list), separate from the Save/Share/Build-another card below it — this
   is specifically "send me a copy," not "what do I do with this page." */
function EmailPlanPrompt({ plan }) {
  const [email, setEmail]   = useState('')
  const [status, setStatus] = useState('idle')   // 'idle' | 'sending' | 'sent' | 'error'

  const handleSubmit = async (e) => {
    e.preventDefault()
    setStatus('sending')
    try {
      await plansApi.email(email, plan)
      setStatus('sent')
      analytics.capture('plan_email_submitted')
    } catch {
      setStatus('error')
    }
  }

  if (status === 'sent') {
    return (
      <Card padding="lg" className="mb-10 text-center">
        <p className="text-body text-sm">Sent — check your inbox for a copy of this plan.</p>
      </Card>
    )
  }

  return (
    <Card padding="lg" className="mb-10">
      <p className="font-display font-semibold text-white text-sm mb-1">Keep this plan</p>
      <p className="text-muted text-xs mb-4">
        This page disappears when you close it. We'll email you the full parts list and costs — no account needed.
      </p>
      <form onSubmit={handleSubmit} className="flex flex-wrap gap-3">
        <input
          type="email"
          required
          autoComplete="email"
          placeholder="you@example.com"
          value={email}
          onChange={e => setEmail(e.target.value)}
          aria-label="Email address"
          className="field-input flex-1 min-w-[200px] !py-2.5 !px-3.5 text-sm"
        />
        <Button type="submit" variant="secondary" size="lg" loading={status === 'sending'}>
          Send
        </Button>
      </form>
      {status === 'error' && (
        <p role="alert" className="text-xs text-red-400 mt-2">Couldn't send that — try again.</p>
      )}
    </Card>
  )
}

/* ─── Account gate — sits between generation finishing and the plan
   showing. No skip: creating a free account (or signing in) is how the plan
   is kept. On success the exact plan already generated is saved to the new
   garage via POST /api/builds/from-preview (no second AI call) and the
   visitor lands on /builds/:id with the stage tracker. A free account that
   already has its one build gets a 403 there — the same upgrade prompt as
   any second build. */
function PlanAccountGate({ plan, buildInput, resumed }) {
  const navigate = useNavigate()
  const { user, signup, login } = useAuth()
  const [mode, setMode]         = useState('signup')   // 'signup' | 'login'
  const [email, setEmail]       = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy]         = useState(false)
  const [error, setError]       = useState(null)
  const [showUpgrade, setShowUpgrade] = useState(false)

  useEffect(() => { analytics.capture('account_gate_shown', { goal: plan.goal, resumed }) }, [plan])

  const switchMode = (next) => { setMode(next); setError(null) }

  const handleSubmit = async (e) => {
    e.preventDefault()
    setBusy(true); setError(null)

    // Already signed in (e.g. a retry after a failed save) skips straight
    // to saving.
    if (!user) {
      try {
        if (mode === 'signup') {
          await signup(email.split('@')[0] || 'Driver', email, password)
          analytics.capture('account_gate_signed_up', { goal: plan.goal })
        } else {
          await login(email, password)
          analytics.capture('account_gate_signed_in', { goal: plan.goal })
        }
      } catch (err) {
        if (mode === 'signup' && err.status === 409) {
          setMode('login')
          setError('You already have an account — sign in to save this plan.')
        } else {
          setError(err.message || 'Something went wrong — try again.')
        }
        analytics.capture('account_gate_auth_failed', { mode, status: err.status })
        setBusy(false)
        return
      }
    }

    try {
      const build = await buildsApi.fromPreview(buildInput, plan)
      clearPendingPlan()
      analytics.capture('plan_saved_to_garage', { build_id: build.id, goal: plan.goal, resumed })
      navigate(`/builds/${build.id}`, { replace: true })
    } catch (err) {
      analytics.capture('plan_save_failed', { status: err.status })
      if (err.status === 403) {
        // This account already used its free build, so this plan can't be
        // saved — drop it, or every planner visit would loop back here.
        clearPendingPlan()
        analytics.capture('plan_limit_hit')
        setShowUpgrade(true)
      } else {
        setError("You're signed in, but we couldn't save the plan — tap Save my plan to retry.")
      }
      setBusy(false)
    }
  }

  const isSignup = mode === 'signup' && !user

  return (
    <div className="fixed inset-0 z-[60] bg-obsidian flex items-center justify-center px-6 overflow-y-auto">
      {showUpgrade && (
        <UpgradePromptModal onClose={() => navigate('/builds', { replace: true })} />
      )}
      <div className="absolute top-0 left-1/2 -translate-x-1/2 w-[600px] h-[400px] bg-accent/[0.08] rounded-full blur-[120px] pointer-events-none" />
      <div className="relative w-full max-w-md py-10 animate-fade-in">
        <p className="eyebrow mb-3">
          {plan.year} {plan.make} {plan.model}
        </p>
        <h1 className="font-display font-black text-white text-4xl tracking-tight leading-tight mb-3">
          Your plan is ready.
        </h1>
        <p className="text-body text-base leading-relaxed mb-8">
          {user
            ? 'Save it to your garage to see it.'
            : isSignup
              ? 'Create a free account to save it to your garage.'
              : 'Sign in to save it to your garage.'}
        </p>

        <form onSubmit={handleSubmit} className="space-y-3">
          {/* 16px+ font (text-lg) on both inputs keeps iOS Safari from
              zooming on focus. */}
          {!user && (
            <>
              <input
                type="email"
                inputMode="email"
                required
                autoComplete="email"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                placeholder="you@example.com"
                value={email}
                onChange={e => setEmail(e.target.value)}
                aria-label="Email address"
                className="field-input w-full !text-lg !py-4 !px-4"
              />
              <input
                type="password"
                required
                minLength={isSignup ? 8 : undefined}
                autoComplete={isSignup ? 'new-password' : 'current-password'}
                placeholder={isSignup ? 'Password (8+ characters)' : 'Password'}
                value={password}
                onChange={e => setPassword(e.target.value)}
                aria-label="Password"
                className="field-input w-full !text-lg !py-4 !px-4"
              />
            </>
          )}
          {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
          <Button type="submit" variant="primary" size="xl" loading={busy} className="w-full">
            Save my plan
          </Button>
        </form>

        {!user && (
          <p className="mt-6 text-center text-sm text-muted">
            {isSignup ? (
              <>Already have an account?{' '}
                <button type="button" onClick={() => switchMode('login')} className="focus-ring rounded-md text-white underline underline-offset-2 py-2">
                  Sign in
                </button>
              </>
            ) : (
              <>New here?{' '}
                <button type="button" onClick={() => switchMode('signup')} className="focus-ring rounded-md text-white underline underline-offset-2 py-2">
                  Create a free account
                </button>
              </>
            )}
          </p>
        )}
      </div>
    </div>
  )
}

const EMAIL_PROMPT_AFTER = 3

export default function PlanPreview() {
  const { state } = useLocation()

  // Falls back to a previously-saved local plan only when there's no
  // router state at all (a direct/refreshed visit) — see lib/savedPlan.js.
  // A plan is only ever written there by an explicit "Save this build"
  // click below, never silently, so this fallback only ever recovers a
  // plan the user actually chose to keep.
  // A direct/refreshed visit with no router state first looks for a plan
  // still waiting on the account gate (lib/pendingPlan.js), then for a
  // locally saved one.
  const [source] = useState(() => {
    if (state?.plan) return state
    const pending = getPendingPlan()
    return pending ? { ...pending, resumed: true } : null
  })
  const [recovered] = useState(() => (!source ? getLocalPlan() : null))
  const plan    = source?.plan    || recovered?.plan
  const vehicle = source?.vehicle || recovered?.vehicle

  // Gate only a freshly generated plan — a recovered (saved) one was
  // already seen. No skip, so the gate only ever ends in a redirect to
  // /builds/:id; buildInput (Planner.jsx) is what that save needs.
  const gated = Boolean(source?.plan && source?.buildInput)
  const [saved, setSaved]           = useState(() => Boolean(recovered))
  const [shareState, setShareState] = useState('idle')   // 'idle' | 'copied' | 'error'

  // `plan`'s reference is stable across re-renders triggered by `saved`/
  // `shareState` changes (it's derived once from router state or the
  // lazy-initialized `recovered`, never recreated) — this only re-fires if
  // the actual plan changes, not on every render, so a save/share click
  // afterward can't cause a duplicate view event.
  // Only fires when the plan itself is shown here (never behind the gate —
  // a gated plan is viewed on /builds/:id instead).
  useEffect(() => { if (plan && !gated) analytics.capture('plan_viewed') }, [plan, gated])

  if (!plan) return <Navigate to="/planner" replace />

  if (gated) return <PlanAccountGate plan={plan} buildInput={source.buildInput} resumed={Boolean(source.resumed)} />

  const handleSave = () => {
    const success = saveLocalPlan(plan, vehicle)
    if (success) setSaved(true)
    // Fires on every click, success or not — a failed save (e.g. private
    // browsing blocking localStorage) is still a meaningful funnel signal,
    // not something to hide by only tracking the happy path.
    analytics.capture('build_save_clicked', { success })
  }

  const handleShare = async () => {
    const topMods = plan.mods.slice(0, 3).map(m => m.name).join(', ')
    const text = `My ${vehicle?.year} ${vehicle?.make} ${vehicle?.model} mod plan from CarMods AI: ${topMods}. `
      + `Estimated $${plan.total_min.toLocaleString()}–$${plan.total_max.toLocaleString()}.`
    const url = window.location.origin   // the site itself, not this page — a refreshed/shared
                                           // /plan/preview can't reload someone else's plan (no ID,
                                           // no account behind it), so this invites them to build
                                           // their own rather than overclaiming a shareable link.

    if (navigator.share) {
      try {
        await navigator.share({ title: 'My CarMods AI build plan', text, url })
        analytics.capture('build_shared', { method: 'web_share' })
      } catch {
        // User dismissed the native share sheet — not an error.
      }
      return
    }

    try {
      await navigator.clipboard.writeText(`${text} ${url}`)
      setShareState('copied')
      analytics.capture('build_shared', { method: 'clipboard' })
    } catch {
      setShareState('error')
    } finally {
      setTimeout(() => setShareState('idle'), 2000)
    }
  }

  return (
    <div className="page-shell relative">

      {/* ── Hero — self-contained around just the heading block. Deliberately
           NOT nested inside anything with transform/opacity/.reveal — that
           silently breaks mix-blend-mode by trapping it in its own stacking
           context (found and fixed on Landing.jsx's features-grid accent;
           same trap avoided here from the start). The orange-tinted gradient
           on the outer div is always visible on its own — if build-hero.jpg
           is ever missing, that's the fallback, not a broken image or flat
           black page. The photo itself is capped to roughly the right half
           and masked so it never sits under the heading text. */}
      <div
        className="relative overflow-hidden"
        style={{
          background: 'linear-gradient(135deg, rgba(255,107,0,0.08) 0%, rgba(10,10,10,0.55) 50%, rgba(10,10,10,0.9) 100%)',
        }}
      >
        <div
          className="hidden md:block absolute inset-y-0 right-0 pointer-events-none"
          style={{
            width: 'min(52%, 640px)',
            backgroundImage: 'url(/images/build-hero.jpg)',
            backgroundSize: 'cover',
            backgroundPosition: 'center 48%',
            mixBlendMode: 'screen',
            opacity: 0.5,
            WebkitMaskImage: 'radial-gradient(circle at 78% 55%, black 0%, black 35%, transparent 75%)',
            maskImage: 'radial-gradient(circle at 78% 55%, black 0%, black 35%, transparent 75%)',
          }}
        />

        {/* Dark radial overlay — strongest over the text (left), fading out
            toward the photo (right), so the heading stays legible regardless
            of what's under it. */}
        <div
          className="absolute inset-0 pointer-events-none"
          style={{
            background: 'radial-gradient(ellipse 70% 100% at 0% 50%, rgba(9,9,9,0.95) 0%, rgba(9,9,9,0.5) 55%, transparent 85%)',
          }}
        />

        <div className="container-content relative z-10 py-8 md:py-12">
          <p className="eyebrow mb-2">Your plan</p>
          <h1
            className="font-display font-black text-white leading-none tracking-tight"
            style={{ fontSize: 'clamp(2.2rem, 4.5vw, 3.4rem)' }}
          >
            {vehicle?.year} {vehicle?.make} {vehicle?.model}
          </h1>
          <p className="text-body mt-3 max-w-2xl">{plan.summary}</p>
        </div>
      </div>

      <div className="container-content pb-6 md:pb-12 relative z-10">

        <Card padding="lg" className="mb-8 mt-8 flex flex-wrap gap-8">
          <div>
            <div className="font-mono text-xs text-muted uppercase tracking-wider mb-1">Estimated total</div>
            <div className="font-display font-black text-white text-2xl">
              ${plan.total_min.toLocaleString()} – ${plan.total_max.toLocaleString()}
            </div>
          </div>
          <div>
            <div className="font-mono text-xs text-muted uppercase tracking-wider mb-1">Budget</div>
            <div className="font-display font-black text-white text-2xl">${plan.budget.toLocaleString()}</div>
          </div>
        </Card>

        {plan.vehicle_verified === false && (
          <p className="text-amber-400/80 text-sm mb-6">
            We don't have verified data for this exact vehicle yet, so this plan uses general platform
            knowledge. Confirm part fitment for your car before buying.
          </p>
        )}

        {plan.budget_warning && (
          <p className="text-body text-sm mb-6">{plan.budget_warning}</p>
        )}

        {/* The email prompt sits after the first few mods rather than at the
            very bottom — no plan viewer had reached it yet, and mobile ad
            traffic rarely scrolls to the end of a page. */}
        <div className="space-y-4 mb-10">
          {plan.mods.slice(0, EMAIL_PROMPT_AFTER).map((mod, i) => (
            <ModCard key={`${mod.name}-${i}`} mod={mod} index={i} vehicle={vehicle} />
          ))}
        </div>

        <EmailPlanPrompt plan={plan} />

        {plan.mods.length > EMAIL_PROMPT_AFTER && (
          <div className="space-y-4 mb-10">
            {plan.mods.slice(EMAIL_PROMPT_AFTER).map((mod, i) => (
              <ModCard
                key={`${mod.name}-${i + EMAIL_PROMPT_AFTER}`}
                mod={mod}
                index={i + EMAIL_PROMPT_AFTER}
                vehicle={vehicle}
              />
            ))}
          </div>
        )}

        <Card padding="lg" className="text-center">
          <p className="text-body text-sm mb-5">
            {saved
              ? 'Saved on this device — it’ll be here next time you visit from this browser.'
              : 'This plan lives on this page only — save it so refreshing or leaving doesn’t lose it.'}
          </p>

          <div className="flex flex-wrap items-center justify-center gap-3 mb-5">
            <Button onClick={handleSave} disabled={saved} variant="primary" size="lg">
              {saved ? 'Saved ✓' : 'Save this build'}
            </Button>
            <Button onClick={handleShare} variant="secondary" size="lg">
              {shareState === 'copied' ? 'Copied!' : shareState === 'error' ? "Couldn't copy" : 'Share this build'}
            </Button>
          </div>

          <Link
            to="/planner"
            onClick={() => analytics.capture('build_another_clicked')}
            className="inline-flex items-center gap-1.5 text-body text-sm font-medium hover:text-white transition-colors"
          >
            Build another car
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
              <path d="M3 9L9 3M5 3h4v4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
            </svg>
          </Link>
        </Card>
      </div>
    </div>
  )
}
