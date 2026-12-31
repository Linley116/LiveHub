import { Arch, Platform, build } from 'electron-builder';

// 旧版 macOS makensis 仅支持 Intel。Windows 上保留原生 makensis.exe，
// 避免新版 makensis.cmd 转发带引号的版本资源参数时截断命令。
const config = process.platform === 'darwin' ? { toolsets: { nsis: '1.2.1' } } : {};
await build({ targets: Platform.WINDOWS.createTarget('nsis', Arch.x64), config });
