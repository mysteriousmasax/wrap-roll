import { create } from 'zustand';
import { api, setToken } from '../api/client';

const CACHED_USER_KEY = 'wraproll_cached_user';
const CACHED_TOKEN_KEY = 'wraproll_cached_token';
const CACHED_LOGIN_KEY = 'wraproll_cached_login';
const CACHED_LOGIN_HASH_KEY = 'wraproll_cached_login_hash';

function readCachedUser() {
  try {
    return JSON.parse(localStorage.getItem(CACHED_USER_KEY) || 'null');
  } catch {
    return null;
  }
}

function cacheUser(user) {
  if (user) localStorage.setItem(CACHED_USER_KEY, JSON.stringify(user));
}

function readCachedToken() {
  return localStorage.getItem(CACHED_TOKEN_KEY);
}

function cacheToken(token) {
  if (token) localStorage.setItem(CACHED_TOKEN_KEY, token);
}

function normalizeIdentifier(value) {
  return String(value || '').trim().toLowerCase();
}

async function hashCredential(identifier, password) {
  const bytes = new TextEncoder().encode(`${normalizeIdentifier(identifier)}:${String(password || '')}`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

const useAuthStore = create((set) => ({
  currentUser: null,
  isAuthenticated: false,
  loading: true,

  init: async () => {
    const token = localStorage.getItem('wraproll_token');
    if (!token) {
      const cachedToken = readCachedToken();
      const cachedUser = readCachedUser();
      if (cachedToken && cachedUser && !navigator.onLine) {
        setToken(cachedToken);
        set({ currentUser: cachedUser, isAuthenticated: true, loading: false });
      } else {
        set({ loading: false, isAuthenticated: false, currentUser: null });
      }
      return;
    }
    try {
      const { user, token: refreshedToken } = await api.me();
      if (refreshedToken) {
        setToken(refreshedToken);
        cacheToken(refreshedToken);
      } else {
        const activeToken = localStorage.getItem('wraproll_token');
        if (activeToken) cacheToken(activeToken);
      }
      cacheUser(user);
      set({ currentUser: user, isAuthenticated: true, loading: false });
    } catch (error) {
      const cachedUser = readCachedUser();
      if (cachedUser && (error.status === 0 || !navigator.onLine)) {
        set({ currentUser: cachedUser, isAuthenticated: true, loading: false });
      } else {
        setToken(null);
        set({ currentUser: null, isAuthenticated: false, loading: false });
      }
    }
  },

  refreshCurrentUser: async () => {
    if (!localStorage.getItem('wraproll_token')) return;
    const { user, token: refreshedToken } = await api.me();
    if (refreshedToken) {
      setToken(refreshedToken);
      cacheToken(refreshedToken);
    }
    cacheUser(user);
    set({ currentUser: user, isAuthenticated: true, loading: false });
  },

  login: async (pin) => {
    try {
      const { user, token } = await api.login(pin);
      setToken(token);
      cacheToken(token);
      cacheUser(user);
      localStorage.setItem(CACHED_LOGIN_KEY, normalizeIdentifier(pin.username));
      if (globalThis.crypto?.subtle) {
        hashCredential(pin.username, pin.password)
          .then((hash) => localStorage.setItem(CACHED_LOGIN_HASH_KEY, hash))
          .catch(() => {});
      }
      set({ currentUser: user, isAuthenticated: true });
      return true;
    } catch (error) {
      if (error.status === 0 || !navigator.onLine) {
        const cachedToken = readCachedToken();
        const cachedUser = readCachedUser();
        const cachedLogin = String(localStorage.getItem(CACHED_LOGIN_KEY) || '').trim();
        const submittedLogin = normalizeIdentifier(pin.username);
        const loginMatches = !cachedLogin || cachedLogin === submittedLogin
          || cachedLogin === normalizeIdentifier(cachedUser.name)
          || cachedLogin === normalizeIdentifier(cachedUser.username);
        if (cachedToken && cachedUser && loginMatches) {
          const savedHash = localStorage.getItem(CACHED_LOGIN_HASH_KEY);
          let passwordMatches = !savedHash;
          if (savedHash && globalThis.crypto?.subtle) {
            passwordMatches = await hashCredential(pin.username, pin.password) === savedHash;
          }
          if (passwordMatches) {
            setToken(cachedToken);
            set({ currentUser: cachedUser, isAuthenticated: true, loading: false });
            return true;
          }
        }
      }
      throw error;
    }
  },

  logout: (preserveCache = false) => {
    api.logout().catch(() => {});
    setToken(null);
    if (!preserveCache) {
      localStorage.removeItem(CACHED_TOKEN_KEY);
      localStorage.removeItem(CACHED_LOGIN_KEY);
      localStorage.removeItem(CACHED_LOGIN_HASH_KEY);
      localStorage.removeItem(CACHED_USER_KEY);
    }
    const cachedUser = readCachedUser();
    set({
      currentUser: preserveCache ? cachedUser : null,
      isAuthenticated: Boolean(preserveCache && cachedUser),
    });
  },

  updateProfile: async (data) => {
    const { user } = await api.updateProfile(data);
    cacheUser(user);
    set({ currentUser: user });
    return user;
  },
}));

if (typeof window !== 'undefined') {
  window.addEventListener('auth:logout', () => useAuthStore.getState().logout(true));
  window.addEventListener('auth:session-expired', () => useAuthStore.getState().logout(true));
}

export default useAuthStore;
