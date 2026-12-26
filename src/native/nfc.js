import { Capacitor, registerPlugin } from '@capacitor/core';

export const NativeNfc = registerPlugin('NativeNfc');

export function isAndroidNativeApp() {
  return Capacitor.getPlatform() === 'android';
}
