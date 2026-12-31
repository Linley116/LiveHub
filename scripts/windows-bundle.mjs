import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { root, checkResources } from './bundle-resources.mjs';

const dist = path.join(root, 'dist');
const app = path.join(dist, 'win-unpacked');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json')));
const installer = path.join(dist, `LiveHub-Setup-${pkg.version}-x64.exe`);

function checkPE(file, x64 = false) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(64);
    assert.equal(fs.readSync(fd, buf, 0, 64, 0), 64);
    assert.equal(buf.toString('ascii', 0, 2), 'MZ');
    assert.equal(fs.readSync(fd, buf, 0, 6, buf.readUInt32LE(60)), 6);
    assert.equal(buf.readUInt32LE(0), 0x4550, 'Windows 可执行文件格式错误');
    if (x64) assert.equal(buf.readUInt16LE(4), 0x8664, '需要 x64 版本');
  } finally {
    fs.closeSync(fd);
  }
}

checkPE(installer);
checkPE(path.join(app, 'LiveHub.exe'), true);
checkPE(path.join(app, 'ffmpeg.dll'), true);
checkResources(path.join(app, 'resources', 'app'));
console.log('Windows x64 主程序、媒体库、安装器文件头及应用资源校验通过');
