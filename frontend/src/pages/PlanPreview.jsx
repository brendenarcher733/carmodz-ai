import { useEffect, useState } from 'react'
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom'
import { useAuth } from '../contexts/AuthContext'
import UpgradePromptModal from '../components/UpgradePromptModal'
import { Card } from '../components/ui/Card'
import { Button } from '../components/ui/Button'
import { ModCard } from '../components/ui/ModCard'
import * as analytics from '../services/analytics'
import { saveLocalPlan, getLocalPlan } from '../lib/savedPlan'
import { clearPendingPlan, getPendingPlan, markPlanLinkSent } from '../lib/pendingPlan'
import { authApi, buildsApi, plansApi } from '../services/api'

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

/* ─── Account gate — sits between generation finishing and the full plan.
   The first FREE_MODS mods show in full as proof the plan is real; the rest
   are blurred behind this card. Email only, no password: most ad visitors
   are in Instagram's in-app browser on iPhone, where creating a password is
   painful. POST /api/auth/magic-link emails a single-use link that carries
   this plan server-side (the link usually opens in Mail/Safari, a different
   browser); opening it creates the account if needed and saves the plan to
   the garage (pages/MagicLink.jsx). No skip.

   Already signed in (e.g. returning with a pending plan) skips the email:
   the plan saves directly via POST /api/builds/from-preview. */
const FREE_MODS = 2

function PlanGateCard({ plan, buildInput, resumed }) {
  const navigate = useNavigate()
  const { user } = useAuth()
  const [email, setEmail]   = useState('')
  const [status, setStatus] = useState('idle')   // idle | sending | sent
  const [error, setError]   = useState(null)
  const [showUpgrade, setShowUpgrade] = useState(false)

  useEffect(() => {
    analytics.capture('account_gate_shown', {
      goal: plan.goal, resumed, signed_in: Boolean(user),
      mods_total: plan.mods.length, mods_visible: Math.min(FREE_MODS, plan.mods.length),
    })
  }, [plan])

  const sendLink = async (e) => {
    e.preventDefault()
    setStatus('sending'); setError(null)
    try {
      await authApi.requestMagicLink(email, buildInput, plan)
      markPlanLinkSent(email)
      analytics.capture('magic_link_requested', { goal: plan.goal, resumed })
      setStatus('sent')
    } catch (err) {
      analytics.capture('magic_link_request_failed', { status: err.status })
      setError(err.status === 429
        ? 'Too many tries — wait a bit and try again.'
        : (err.message || "Couldn't send that — check the email and try again."))
      setStatus('idle')
    }
  }

  const saveSignedIn = async () => {
    setStatus('sending'); setError(null)
    try {
      const build = await buildsApi.fromPreview(buildInput, plan)
      clearPendingPlan()
      analytics.capture('plan_saved_to_garage', { build_id: build.id, goal: plan.goal, resumed, method: 'signed_in' })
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
        setError("We couldn't save the plan — tap Save my plan to retry.")
      }
      setStatus('idle')
    }
  }

  const hidden = Math.max(0, plan.mods.length - FREE_MODS)

  return (
    <div id="plan-gate" className="scroll-mt-24">
    <Card padding="lg" className="relative shadow-2xl border-accent/30">
      {showUpgrade && (
        <UpgradePromptModal onClose={() => navigate('/builds', { replace: true })} />
      )}

      {status === 'sent' ? (
        <div role="status">
          <h2 className="font-display font-black text-white text-2xl tracking-tight mb-2">Check your email.</h2>
          <p className="text-body text-base leading-relaxed mb-5">
            We sent a link to <span className="text-white font-semibold break-all">{email}</span>.
            Tap it to open your full plan — it's saved to your free garage.
          </p>
          <button
            type="button"
            onClick={() => { setStatus('idle'); analytics.capture('magic_link_change_email') }}
            className="focus-ring rounded-md text-sm text-muted hover:text-body underline underline-offset-2 py-2"
          >
            Wrong email? Send it again
          </button>
        </div>
      ) : (
        <>
          <h2 className="font-display font-black text-white text-2xl tracking-tight mb-2">
            {hidden > 0 ? `Unlock all ${plan.mods.length} mods.` : 'Your plan is ready.'}
          </h2>
          <p className="text-body text-base leading-relaxed mb-5">
            {hidden > 0 ? 'The exact parts, where to buy them, and install notes. ' : ''}
            {user
              ? 'Save it to your garage to see the full plan.'
              : "Enter your email and we'll send a link to your full plan — saved to your free garage."}
          </p>

          {user ? (
            <Button onClick={saveSignedIn} size="xl" loading={status === 'sending'} className="w-full">
              Save my plan
            </Button>
          ) : (
            <form onSubmit={sendLink} className="space-y-3">
              {/* 16px+ font (text-lg) keeps iOS Safari from zooming on focus. */}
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
              <Button type="submit" variant="primary" size="xl" loading={status === 'sending'} className="w-full">
                Email me my full plan
              </Button>
              <p className="text-xs text-muted text-center">No password. Free. Works for existing accounts too.</p>
            </form>
          )}
          {error && <p role="alert" className="text-sm text-red-400 mt-3">{error}</p>}
        </>
      )}
    </Card>
    </div>
  )
}

/* ─── The rest of the plan, outlined. Ad visitors left the gate within
   seconds when everything past the first two mods was a blur — there was
   nothing to want. Stage, category and price stay visible so the scope of
   the build is clear; the part itself (the name is a specific brand and
   part number) and the details are what the email unlocks. */
function LockedOutline({ mods, startIndex }) {
  if (!mods.length) return null
  const min = mods.reduce((s, m) => s + (m.price_min || 0), 0)
  const max = mods.reduce((s, m) => s + (m.price_max || 0), 0)
  return (
    <div className="mb-6">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 mb-3 px-1">
        <h2 className="font-display font-bold text-white text-lg">
          {mods.length} more mod{mods.length === 1 ? '' : 's'} in your plan
        </h2>
        <span className="font-mono text-sm text-muted">${min.toLocaleString()}–${max.toLocaleString()}</span>
      </div>
      <ol className="rounded-2xl border border-white/[0.07] bg-surface divide-y divide-white/[0.05]">
        {mods.map((mod, i) => (
          <li key={`${mod.name}-${i}`} className="flex items-center gap-3 px-4 py-3.5">
            <span className="font-mono text-xs text-muted w-5 shrink-0">{startIndex + i + 1}</span>
            <span className="font-mono text-[11px] font-semibold text-accent border border-accent/30 rounded px-1.5 py-0.5 shrink-0">S{mod.stage}</span>
            <div className="min-w-0 flex-1">
              <div className="text-white text-sm font-semibold capitalize truncate">{mod.category}</div>
              <div aria-hidden="true" className="h-2.5 w-28 mt-1.5 rounded bg-white/10 blur-[2px]" />
              <span className="sr-only">Part locked</span>
            </div>
            <span className="font-mono text-sm text-white shrink-0">
              ${mod.price_min.toLocaleString()}–${mod.price_max.toLocaleString()}
            </span>
            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="text-muted shrink-0">
              <rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" />
            </svg>
          </li>
        ))}
      </ol>
    </div>
  )
}

const EMAIL_PROMPT_AFTER = 3

export default function PlanPreview() {
  const { state } = useLocation()
  const { user } = useAuth()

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
  // already seen. buildInput (Planner.jsx) is what saving it needs.
  const gated = Boolean(source?.plan && source?.buildInput)
  const [saved, setSaved]           = useState(() => Boolean(recovered))
  const [shareState, setShareState] = useState('idle')   // 'idle' | 'copied' | 'error'

  // `plan`'s reference is stable across re-renders triggered by `saved`/
  // `shareState` changes (it's derived once from router state or the
  // lazy-initialized `recovered`, never recreated) — this only re-fires if
  // the actual plan changes, not on every render, so a save/share click
  // afterward can't cause a duplicate view event.
  // Only the ungated (full) plan counts as viewed — a gated one is viewed
  // on /builds/:id once saved.
  useEffect(() => { if (plan && !gated) analytics.capture('plan_viewed') }, [plan, gated])

  // The gate card sits below the free mods, which are tall on a phone — a
  // pinned bar points to it until it's on screen.
  const [gateInView, setGateInView] = useState(false)
  useEffect(() => {
    if (!gated) return
    const el = document.getElementById('plan-gate')
    if (!el || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver(([entry]) => setGateInView(entry.isIntersecting), { threshold: 0.2 })
    io.observe(el)
    return () => io.disconnect()
  }, [gated])

  const jumpToGate = () => {
    analytics.capture('gate_jump_clicked')
    document.getElementById('plan-gate')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    document.querySelector('#plan-gate input[type=email]')?.focus({ preventScroll: true })
  }

  if (!plan) return <Navigate to="/planner" replace />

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

        {/* A returning visitor who taps a year on the landing page is sent
            back here (Planner.jsx) — without this it looked like the site
            was broken, since they asked for a new plan and got the old one. */}
        {gated && source.resumed && !user && (
          <div role="status" className="mt-6 rounded-xl border border-accent/30 bg-accent/10 px-4 py-3 text-sm text-body">
            <span className="text-white font-semibold">You already built a plan — here it is.</span>{' '}
            Each visitor gets one free plan. Enter your email below to unlock the rest of it.
          </div>
        )}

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

        {gated ? (
          <>
            {/* Proof first: the opening mods in full, the rest blurred
                behind the gate card. */}
            <div className="space-y-4 mb-6">
              {plan.mods.slice(0, FREE_MODS).map((mod, i) => (
                <ModCard key={`${mod.name}-${i}`} mod={mod} index={i} vehicle={vehicle} />
              ))}
            </div>
            <LockedOutline mods={plan.mods.slice(FREE_MODS)} startIndex={FREE_MODS} />
            <div className="mb-10">
              <PlanGateCard plan={plan} buildInput={source.buildInput} resumed={Boolean(source.resumed)} />
            </div>
          </>
        ) : (
          <>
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
          </>
        )}

        {!gated && <Card padding="lg" className="text-center">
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
        </Card>}
      </div>

      {gated && !gateInView && (
        <div
          className="fixed inset-x-0 z-40 px-4 pb-3 pt-2 animate-fade-in"
          style={{ bottom: 'var(--bottom-nav-height)' }}
        >
          <Button onClick={jumpToGate} size="xl" className="w-full max-w-md mx-auto shadow-glow flex">
            Get my full plan ↓
          </Button>
        </div>
      )}
    </div>
  )
}
