import React, { useEffect } from 'react'
import ReactDOM from 'react-dom/client'
import { BrowserRouter, Routes, Route, useLocation } from 'react-router-dom'
import { AuthProvider } from './contexts/AuthContext'
import * as analytics from './services/analytics'
import { ProtectedRoute } from './components/ProtectedRoute'
import { AdminRoute }  from './components/AdminRoute'
import { Navbar }      from './components/layout/Navbar'
import { BottomNav }   from './components/layout/BottomNav'
import { EmailVerificationBanner } from './components/EmailVerificationBanner'
import Landing         from './pages/Landing'
import Planner         from './pages/Planner'
import PlanPreview     from './pages/PlanPreview'
import Builds          from './pages/Builds'
import BuildDetail     from './pages/BuildDetail'
import Advisor         from './pages/Advisor'
import Login           from './pages/Login'
import Signup          from './pages/Signup'
import ForgotPassword  from './pages/ForgotPassword'
import ResetPassword   from './pages/ResetPassword'
import VerifyEmail     from './pages/VerifyEmail'
import MagicLink       from './pages/MagicLink'
import ExampleBuild    from './pages/ExampleBuild'
import Admin           from './pages/Admin'
import Analytics       from './pages/Analytics'
import Billing         from './pages/Billing'
import './styles/globals.css'

analytics.init()

// SPA route changes don't trigger a real page load, so PostHog's own
// autocapture pageview (which only fires once) can't see them — this
// fires a $pageview on every client-side navigation instead, which is what
// makes page-level drop-off/funnel analysis possible at all.
// The planner funnel is where anonymous visitors drop off before they ever
// sign up, so replay starts on entering it rather than only on login.
const REPLAY_PATHS = ['/planner', '/plan/preview', '/example-build']
// Ad visitors are recorded from the landing page on, since that's where
// nearly all of them leave. Read once at load — the UTM params are gone
// from the URL after the first in-app navigation.
// Meta always appends fbclid, even when an ad's UTM parameters are missing,
// and Instagram's in-app browser often arrives with only the referrer.
const _params = new URLSearchParams(window.location.search)
const FROM_AD = _params.has('utm_source') || _params.has('fbclid')
  || /(^|\.)(facebook|instagram)\.com$/.test((() => { try { return new URL(document.referrer).hostname } catch { return '' } })())

function RouteTracker() {
  const location = useLocation()
  useEffect(() => {
    analytics.capture('$pageview', { path: location.pathname })
    if (FROM_AD || REPLAY_PATHS.some(p => location.pathname.startsWith(p))) {
      analytics.startSessionRecording()
    }
  }, [location.pathname])
  return null
}

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <BrowserRouter>
      <AuthProvider>
        <RouteTracker />
        {/* Login and Signup render without the Navbar. */}
        <Routes>
          <Route path="/login"           element={<Login />}          />
          <Route path="/signup"          element={<Signup />}         />
          <Route path="/forgot-password" element={<ForgotPassword />} />
          <Route path="/reset-password"  element={<ResetPassword />}  />
          <Route path="/verify-email"    element={<VerifyEmail />}    />
          <Route path="/auth/magic"      element={<MagicLink />}      />
          <Route
            path="*"
            element={
              <>
                <Navbar />
                <EmailVerificationBanner />
                <BottomNav />
                <Routes>
                  <Route path="/"           element={<Landing />}     />
                  <Route path="/planner"    element={<Planner />}     />
                  <Route path="/plan/preview" element={<PlanPreview />} />
                  <Route path="/builds"     element={<ProtectedRoute><Builds /></ProtectedRoute>}      />
                  <Route path="/builds/:id" element={<ProtectedRoute><BuildDetail /></ProtectedRoute>} />
                  <Route path="/advisor"       element={<Advisor />}      />
                  <Route path="/example-build"  element={<ExampleBuild />}  />
                  <Route path="/admin"          element={<AdminRoute><Admin /></AdminRoute>}  />
                  <Route path="/admin/analytics" element={<AdminRoute><Analytics /></AdminRoute>}  />
                  <Route path="/billing"        element={<ProtectedRoute><Billing /></ProtectedRoute>}  />
                </Routes>
              </>
            }
          />
        </Routes>
      </AuthProvider>
    </BrowserRouter>
  </React.StrictMode>
)
