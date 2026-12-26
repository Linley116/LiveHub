import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// 临时文件与目标同目录，写完再原子替换。账号只走这一层，不生成备份。
export function replaceJSON(file, data) {
  return replace(file, JSON.stringify(data, null, 2) + '\n', true);
}

async function replace(file, text, flush = false) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(tmp, text, { mode: 0o600, flag: 'wx', flush });
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
}

// 只备份已经读过且通过校验的快照。两份都不存在才视作首次启动。
export function recoverableJSON(file, valid, empty) {
  let previous;
  return {
    async load() {
      let failure;
      for (const candidate of [file, file + '.bak']) {
        try {
          const text = await fs.readFile(candidate, 'utf8');
          const data = JSON.parse(text);
          if (!valid(data)) throw Error('数据格式错误');
          previous = text;
          return data;
        } catch (err) {
          if (err.code !== 'ENOENT') failure ??= err;
        }
      }
      if (failure) throw failure;
      return empty;
    },
    async write(data) {
      const text = JSON.stringify(data, null, 2) + '\n';
      if (previous) await replace(file + '.bak', previous);
      await replace(file, text);
      previous = text;
    },
  };
}
