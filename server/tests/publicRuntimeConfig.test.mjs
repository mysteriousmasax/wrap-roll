import assert from 'node:assert/strict';
import test from 'node:test';
import { createPublicRuntimeConfigScript } from '../utils/publicRuntimeConfig.js';

test('public runtime configuration contains only browser configuration and escapes script delimiters', () => {
  assert.equal(
    createPublicRuntimeConfigScript({ googleMapsApiKey: 'browser-key-for-test' }),
    'window.__WRAP_ROLL_PUBLIC_CONFIG__ = {"googleMapsApiKey":"browser-key-for-test"};',
  );
  assert.equal(
    createPublicRuntimeConfigScript({ googleMapsApiKey: '</script><script>alert(1)</script>' }),
    'window.__WRAP_ROLL_PUBLIC_CONFIG__ = {"googleMapsApiKey":"\\u003c/script>\\u003cscript>alert(1)\\u003c/script>"};',
  );
  assert.equal(
    createPublicRuntimeConfigScript(),
    'window.__WRAP_ROLL_PUBLIC_CONFIG__ = {"googleMapsApiKey":""};',
  );
});
