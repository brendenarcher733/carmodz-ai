import { useEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { authApi } from '../services/api'
import { useAuth } from '../contexts/AuthContext'
import { clearPendingPlan, clearPlanLinkSent } from '../lib/pendingPlan'
import * as analytics from '../services/analytics'
import { AuthCard } from '../components/layout/AuthCard'
import { Spinner } from '../components/ui/Spinner'
import { Button } from '../components/ui/Button'

/* Opened from the emailed sign-in link (routers/auth.py magic-link). Signs
   the visitor in and, when the link carried their preview plan, lands them
   on it in their garage. Usually opened in a different browser (Mail/Safari)
   than the one that generated the plan — the plan travels server-side. */
export default function MagicLink() {
  const [searchParams] = useSearchParams()
  const token = searchParams.get('token') || ''
  const navigate = useNavigate()
  const { adoptSession } = useAuth()
  const [status, setStatus] = useState(token ? 'verifying' : 'error')   // verifying | limit | error
  const [error, setError]   = useState(token ? null : 'This link is missing its sign-in token.')
  // The token is single-use; React StrictMode runs effects twice in dev.
  const started = useRef(false)

  useEffect(() => {
    if (!token || started.current) return
    started.current = true
    authApi.verifyMagicLink(token)
      .then(data => {
        adoptSession(data)
        clearPlanLinkSent()
        if (data.build_id) {
          clearPendingPlan()
          analytics.capture('plan_saved_to_garage', { build_id: data.build_id, method: 'magic_link' })
          navigate(`/builds/${data.build_id}`, { replace: true })
        } else if (data.build_limit_hit) {
          clearPendingPlan()
          analytics.capture('plan_limit_hit', { method: 'magic_link' })
          setStatus('limit')
        } else {
          navigate('/builds', { replace: true })
        }
      })
      .catch(err => {
        analytics.capture('magic_link_failed', { status: err.status })
        setError(err.message || 'This link is invalid or has expired.')
        setStatus('error')
      })
  }, [token])

  return (
    <AuthCard className="text-center">
      {status === 'verifying' && (
        <>
          <div className="flex justify-center mb-6"><Spinner size="lg" /></div>
          <p className="text-body text-sm">Opening your plan…</p>
        </>
      )}

      {status === 'limit' && (
        <>
          <h1 className="font-display font-black text-white text-2xl tracking-tight mb-2">You're signed in</h1>
          <p className="text-body text-sm mb-8">
            Your free account already has its one saved build, so this plan wasn't added.
            Pro is $5/month for unlimited builds.
          </p>
          <div className="space-y-3">
            <Button to="/billing" size="xl" fullWidth>Upgrade to Pro</Button>
            <Button to="/builds" variant="secondary" size="xl" fullWidth>Go to my garage</Button>
          </div>
        </>
      )}

      {status === 'error' && (
        <>
          <h1 className="font-display font-black text-white text-2xl tracking-tight mb-2">This link didn't work</h1>
          <p className="text-body text-sm mb-8">{error}</p>
          <Button to="/planner" variant="secondary" size="xl" fullWidth>
            Back to CarMods AI
          </Button>
        </>
      )}
    </AuthCard>
  )
}
