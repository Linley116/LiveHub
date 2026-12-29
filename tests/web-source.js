import { readFileSync } from 'node:fs';

// 按浏览器加载顺序执行真实脚本，只跳过依赖完整 DOM 的首页初始化。
const read = file => readFileSync(new URL('../web/' + file, import.meta.url), 'utf8');
export const source = read('playback-session.js') + '\n' + read('danmaku-flight.js') + '\n' + read('app.js').replace(/\ninit\(\);\s*$/, '');
