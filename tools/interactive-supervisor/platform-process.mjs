// Compatibility facade; platform implementations own process acquisition.
import { platformFor } from './platform.mjs';
export { PROCESS_TIMEOUT_MS, PROCESS_PLATFORMS } from './platform-windows.mjs';
export function readProcesses(rootPid,{platform:os,...options}={}) { return platformFor(os).readProcesses(rootPid,options); }
