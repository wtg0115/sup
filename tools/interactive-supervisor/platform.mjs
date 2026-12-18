import { windowsPlatform } from './platform-windows.mjs';
import { posixPlatform } from './platform-posix.mjs';
export function platformFor(os = process.platform) {
  if(os==='win32')return windowsPlatform;
  if(os==='linux'||os==='darwin')return posixPlatform;
  return posixPlatform;
}
export const platform = platformFor();
