import { useState } from 'react';
import { ArrowRight, Eye, EyeOff, LockKeyhole, ShieldCheck, UserRound } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import useAuthStore from '../../store/useAuthStore';
import { ApiError } from '../../api/client';
import BrandLogo from '../../components/brand/BrandLogo';

export default function LoginPage() {
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [locationStatus, setLocationStatus] = useState('');
  const login = useAuthStore((s) => s.login);
  const navigate = useNavigate();

  const attemptLogin = async () => {
    setLoading(true);
    setError('');
    setLocationStatus('Checking sign-in access...');
    try {
      let location = null;
      if (navigator.geolocation) {
        setLocationStatus('Requesting your location...');
        try {
          location = await new Promise((resolve, reject) => {
            navigator.geolocation.getCurrentPosition(
              (position) => resolve({ latitude: position.coords.latitude, longitude: position.coords.longitude }),
              () => reject(new Error('Location unavailable')),
              { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
            );
          });
        } catch {
          location = null;
          setLocationStatus('Location unavailable — continuing without GPS.');
        }
      } else {
        setLocationStatus('Location unavailable — continuing without GPS.');
      }

      setLocationStatus('Signing in...');
      await login({ username: identifier, password, location: location || undefined });
      const role = useAuthStore.getState().currentUser?.role;
      const landingRoutes = {
        kitchen: '/staff-playbook',
        manager: '/staff-playbook',
        executive: '/analytics',
        admin: '/pos',
        foh: '/staff-playbook',
      };
      navigate(landingRoutes[role] || '/pos');
    } catch (err) {
      setError(err instanceof ApiError && err.status === 0
        ? navigator.onLine
          ? 'Cannot reach the server. Check mobile data or Wi-Fi, then try again.'
          : 'This device has no saved offline staff session. Connect to the internet, sign in once, then it can be reused offline.'
        : err instanceof ApiError ? err.message : 'Unable to sign in. Please check your username and PIN/password.');
      setPassword('');
      setLocationStatus('');
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = (event) => {
    event.preventDefault();
    if (!identifier || !password) {
      setError('Enter your username and PIN/password to continue.');
      return;
    }
    attemptLogin();
  };

  return (
    <div className="login-screen min-h-screen bg-[#fffaf3] px-4 py-8 text-[#1f1f1f]">
      <div className="mx-auto flex max-w-6xl overflow-hidden rounded-[30px] border border-[#f3e5d7] bg-white shadow-[0_30px_80px_rgba(36,33,30,0.12)]">
        <div className="hidden w-1/2 bg-[#161311] p-10 text-white lg:flex lg:flex-col lg:justify-between">
          <div>
            <div className="mb-8">
              <BrandLogo className="login-brand-logo-on-dark" variant="dark" />
            </div>
            <h1 className="max-w-md font-[Georgia] text-5xl font-bold leading-none text-white">Fresh meals, better service.</h1>
            <p className="mt-5 max-w-md text-base text-[#f3e5d7]">
              Sign in to the restaurant operations portal and manage orders, kitchen flow, staff, and sales in one place.
            </p>
          </div>

        </div>

        <div className="flex w-full items-center justify-center bg-[#fffdf9] p-6 sm:p-10 lg:w-1/2">
          <div className="w-full max-w-md">
            <div className="mb-8 text-center lg:text-left">
              <div className="mx-auto mb-4 inline-flex items-center gap-2 rounded-full border border-[#f0d9a8] bg-[#fff3dc] px-4 py-2 shadow-sm lg:mx-0">
                <BrandLogo className="login-brand-logo" variant="light" />
              </div>
              <h2 className="text-3xl font-bold text-[#1d1a17]">Welcome back</h2>
              <p className="mt-2 text-sm text-[#665f5a]">Use your username and PIN or password to access your dashboard.</p>
            </div>

            <form onSubmit={handleSubmit} className="space-y-5">
              <label className="block">
                <span className="mb-2 block text-xs font-semibold uppercase tracking-[0.2em] text-[#665f5a]">Username or staff name</span>
                <div className="relative">
                  <UserRound size={17} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[#8a817a]" />
                  <input
                    autoComplete="username"
                    value={identifier}
                    onChange={(event) => setIdentifier(event.target.value)}
                    className="w-full rounded-2xl border border-[#e5d4bf] bg-white py-3 pl-10 pr-4 text-sm text-[#1f1f1f] outline-none transition focus:border-[#e00000] focus:ring-4 focus:ring-[#f9d7d7]"
                    placeholder="e.g. adila.ismail or Adila Ismail"
                  />
                </div>
              </label>

              <label className="block">
                <span className="mb-2 block text-xs font-semibold uppercase tracking-[0.2em] text-[#665f5a]">PIN or password</span>
                <div className="relative">
                  <LockKeyhole size={17} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[#8a817a]" />
                  <input
                    autoComplete="current-password"
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    className="w-full rounded-2xl border border-[#e5d4bf] bg-white py-3 pl-10 pr-12 text-sm text-[#1f1f1f] outline-none transition focus:border-[#e00000] focus:ring-4 focus:ring-[#f9d7d7]"
                    placeholder="Enter your PIN or password"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((visible) => !visible)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 rounded-lg p-1 text-[#8a817a] transition hover:bg-[#fff3dc] hover:text-[#e00000]"
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    title={showPassword ? 'Hide password' : 'Show password'}
                  >
                    {showPassword ? <EyeOff size={17} /> : <Eye size={17} />}
                  </button>
                </div>
              </label>

              {error && (
                <div className="rounded-2xl border border-[#f9d7d7] bg-[#fff1f1] px-3 py-2 text-sm font-medium text-[#b3261e]">
                  {error}
                </div>
              )}

              <button
                type="submit"
                disabled={loading}
                className="flex w-full items-center justify-center gap-2 rounded-2xl bg-[#e00000] px-5 py-3.5 text-sm font-bold uppercase tracking-[0.1em] text-white transition hover:bg-[#ba0000] disabled:cursor-not-allowed disabled:opacity-60"
              >
                {loading ? 'Signing in...' : 'Sign in'}
                <ArrowRight size={16} />
              </button>
              {locationStatus && <p className="text-center text-xs text-[#665f5a]">{locationStatus}</p>}
            </form>

            <div className="mt-6 flex items-center gap-3 rounded-2xl border border-[#f0e7db] bg-[#fff7eb] px-3 py-2 text-xs text-[#574f49]">
              <ShieldCheck size={16} className="text-[#d5a726]" />
              Secure access for staff, managers, and administrators.
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
