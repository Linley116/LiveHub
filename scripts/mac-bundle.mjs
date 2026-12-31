import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { root, checkResources, electronVersion } from './bundle-resources.mjs';
export { root, isRuntimeSource } from './bundle-resources.mjs';
export const defaultBundle = path.join(root, 'dist/mac-arm64/LiveHub.app');

export function checkBundle(bundle, { sync = false } = {}) {
  const dir = path.join(bundle, 'Contents/Resources/app');
  const info = path.join(bundle, 'Contents/Frameworks/Electron Framework.framework/Resources/Info.plist');
  const version = execFileSync('plutil', ['-extract', 'CFBundleVersion', 'raw', info], { encoding: 'utf8' }).trim();
  if (version !== electronVersion) throw new Error('Electron 版本与锁文件不符');
  checkResources(dir, { sync });
  if (!sync) execFileSync('codesign', ['--verify', '--deep', '--strict', bundle]);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  checkBundle(process.argv[2] || defaultBundle);
  console.log('Mac 应用内容、版本及本地签名校验通过');
}
