// 只读校验也供快速同步使用，避免把开发配置、调试入口或旧版依赖带回包里。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

export const root = fileURLToPath(new URL('../', import.meta.url));
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const manifest = json(path.join(root, 'package.json'));
const lock = json(path.join(root, 'package-lock.json')).packages;
export const electronVersion = lock['node_modules/electron'].version;

export function isRuntimeSource(rel) {
  rel = rel.replaceAll('\\', '/');
  const patterns = manifest.build.files;
  return /^(desktop|server|web)\//.test(rel) &&
    patterns.some(p => !p.startsWith('!') && path.posix.matchesGlob(rel, p)) &&
    !patterns.some(p => p.startsWith('!') && path.posix.matchesGlob(rel, p.slice(1)));
}

function check(ok, reason) {
  if (!ok) throw new Error(reason);
}

export function checkResources(dir, { sync = false } = {}) {
  const pkg = json(path.join(dir, 'package.json'));
  for (const key of ['name', 'version', 'type', 'main', 'dependencies']) {
    check(isDeepStrictEqual(pkg[key], manifest[key]), '应用元数据或依赖已变更');
  }
  check(!pkg.build && !pkg.devDependencies && !pkg.scripts, '包含开发用清单');
  for (const [key, dep] of Object.entries(lock)) {
    if (!key || dep.dev || dep.optional) continue;
    const file = path.join(dir, key, 'package.json');
    check(fs.existsSync(file) && json(file).version === dep.version, key + ' 缺失或版本不符');
  }
  for (const file of fs.readdirSync(dir, { recursive: true })) {
    const rel = file.replaceAll('\\', '/');
    const stat = fs.lstatSync(path.join(dir, rel));
    check(!stat.isSymbolicLink(), '应用资源包含符号链接');
    if (stat.isDirectory() || rel === 'package.json') continue;
    if (rel.startsWith('node_modules/')) {
      check(!/\.(map|log|jsonl)$|\/(\.env(\..*)?|\.npmrc|accounts\.json|rooms\.json|prefs\.json)$/i.test(rel), '包含调试文件或本地配置');
      if (rel.endsWith('/package.json')) {
        const dep = lock[path.posix.dirname(rel)];
        check(dep && !dep.dev, '包含开发依赖或锁文件外的依赖');
      }
      continue;
    }
    check(isRuntimeSource(rel) && fs.existsSync(path.join(root, rel)), '存在多余或已删除的应用文件');
  }
  for (const [name, files] of Object.entries({
    'hls.js': ['hls.min.js'],
    'mpegts.js': ['mpegts.js', 'mpegts.js.LICENSE.txt'],
  })) {
    const base = path.join(dir, 'node_modules', name);
    check(isDeepStrictEqual(fs.readdirSync(base).sort(), ['LICENSE', 'dist', 'package.json']), name + ' 包内容异常');
    check(isDeepStrictEqual(fs.readdirSync(path.join(base, 'dist')).sort(), files), name + ' 播放资源不符');
  }
  if (!sync) {
    for (const base of ['desktop', 'server', 'web']) {
      for (const file of fs.readdirSync(path.join(root, base), { recursive: true })) {
        const rel = path.join(base, file);
        if (isRuntimeSource(rel)) {
          check(fs.readFileSync(path.join(root, rel)).equals(fs.readFileSync(path.join(dir, rel))), rel + ' 内容不符');
        }
      }
    }
  }
}
