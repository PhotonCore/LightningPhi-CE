import * as path from 'path';
import { isolationMode } from './tool-backend/mode';
import { workspaceMode } from './workspace-mode';

/**
 * 运行目录的唯一构造函数（Python 侧是 roots.runs_root / run_dir）。
 * 沙箱与工作区模式是 <工作区>/runs；本机模式（打开的是平台检出）沿用平台自己的 out/runs。
 */
export function runPath(root: string, ...parts: string[]): string {
    const userWorkspace = isolationMode(process.env) === 'sandbox' || !!workspaceMode(root);
    return path.join(root, ...userWorkspace ? ['runs'] : ['out', 'runs'], ...parts);
}
