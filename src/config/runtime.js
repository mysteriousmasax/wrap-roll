import { Capacitor } from '@capacitor/core';

const DEFAULT_PUBLIC_API = 'https://wrapandrolltz.com/api';
const DEFAULT_PUBLIC_WS = 'wss://wrapandrolltz.com/ws';
const API_STORAGE_KEY = 'wraproll_api_base_url';
const WS_STORAGE_KEY = 'wraproll_ws_url';

export function getApiBaseUrl() {
  const saved = localStorage.getItem(API_STORAGE_KEY)?.trim();
  if (saved) return saved.replace(/\/+$/, '');

  const configured = import.meta.env.VITE_API_BASE_URL?.trim();
  if (configured) return configured.replace(/\/+$/, '');

  return Capacitor.isNativePlatform() ? DEFAULT_PUBLIC_API : '/api';
}

export function getWsUrl() {
  const saved = localStorage.getItem(WS_STORAGE_KEY)?.trim();
  if (saved) return saved;

  const configured = import.meta.env.VITE_WS_URL?.trim();
  if (configured) return configured;

  if (Capacitor.isNativePlatform()) return DEFAULT_PUBLIC_WS;

  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${import.meta.env.DEV ? 'localhost:3000' : window.location.host}/ws`;
}

export function setRuntimeEndpoints({ apiUrl, wsUrl }) {
  if (apiUrl) localStorage.setItem(API_STORAGE_KEY, apiUrl.trim().replace(/\/+$/, ''));
  if (wsUrl) localStorage.setItem(WS_STORAGE_KEY, wsUrl.trim());
}
