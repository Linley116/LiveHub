import { Arch, Platform, build } from 'electron-builder';

// 旧版 macOS makensis 仅支持 Intel。Windows 上保留原生 makensis.exe，
// 避免新版 makensis.cmd 转发带引号的版本资源参数时截断命令。
const config = process.platform === 'darwin' ? { toolsets: { nsis: '1.2.1' } } : {};
// dist:win 只生成安装包，避免 electron-builder 在主线 CI 中自动尝试发布。
await build({ publish: 'never', targets: Platform.WINDOWS.createTarget('nsis', Arch.x64), config });
