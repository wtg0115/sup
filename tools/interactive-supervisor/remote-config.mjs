// Pure configuration: importing this never loads the HTTP server.
export const REMOTE_DEFAULT = Object.freeze({ enabled: false, host: '127.0.0.1', port: 43127, mainPort:43128, origin: null });
export function remoteSetting(config) {
  const v = config?.interactive?.remote;
  if (v === undefined) return { ...REMOTE_DEFAULT };
  if (!v || Array.isArray(v) || typeof v !== 'object' || typeof v.enabled !== 'boolean') throw new Error('interactive.remote.enabled 는 true|false');
  const setting = { ...REMOTE_DEFAULT, ...v };
  if (setting.host !== '127.0.0.1' || !Number.isInteger(setting.port) || setting.port < 0 || setting.port > 65535) throw new Error('원격은 127.0.0.1 에만 열 수 있어.');
  if(!Number.isInteger(setting.mainPort)||setting.mainPort<0||setting.mainPort>65535||(setting.port!==0&&setting.mainPort===setting.port))throw new Error('문과 본 서버 포트는 서로 다른 숫자로 줘.');
  if (setting.enabled) {
    let url; try { url = new URL(setting.origin); } catch { }
    if (!url || url.protocol !== 'https:' || url.origin !== setting.origin || url.username || url.password) throw new Error('Origin은 https://주소까지만 줘. 끝의 / 또는 /door/ 같은 경로는 빼. http 대신 https를 써.');
  }
  return setting;
}
