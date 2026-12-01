export function createPublicRuntimeConfigScript({ googleMapsApiKey = '' } = {}) {
  const config = JSON.stringify({ googleMapsApiKey }).replace(/</g, '\\u003c');
  return `window.__WRAP_ROLL_PUBLIC_CONFIG__ = ${config};`;
}
