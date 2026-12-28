// A fixture location override keeps WSL builds/tests inside the current task's private scratch.
import { realpathSync, lstatSync } from 'node:fs';
import { isAbsolute } from 'node:path';
export const testRoot = process.env.SUP_PTY_TEST_ROOT || '/tmp/pty-posix';
if (process.platform !== 'win32' && process.env.SUP_PTY_TEST_ROOT) {
  const systemTmp = realpathSync('/tmp'), info = lstatSync(testRoot, { bigint: true });
  if (!isAbsolute(testRoot) || realpathSync(testRoot) !== testRoot || !testRoot.startsWith(systemTmp+'/')
      || !info.isDirectory() || info.isSymbolicLink() || info.uid !== BigInt(process.getuid()) || (info.mode&0o777n)!==0o700n)
    throw new Error('unsafe POSIX test root');
}
