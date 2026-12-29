import * as fs from 'fs';
import * as path from 'path';
import { execFile } from './tool-backend/process-runner';
import { isolationMode } from './tool-backend/mode';
import { ToolCall } from './tool-backend/types';

/**
 * 工作区模式：后端环境设了 ACCEL_WORKSPACE，打开的文件夹就是它，平台代码在另一处（ACCEL_PLATFORM_ROOT）。
 * 工作区是 plain 布局（spec/ params/ runs/ …），没有 scripts/：注册表从平台根读，环节经平台的 scripts/common/stage_run.py 启动，
 * 产物落在 <工作区>/runs/<id>；视图读的 out/runs 由布局垫片软链过去（tool-backend/layout-shim.ts）。
 * 没设 ACCEL_WORKSPACE、打开的不是它、它就是平台根、或 sandbox 模式（走 tools.sock）时返回 undefined：旧路径不变。
 */
export interface WorkspaceMode {
    workspace: string;
    /** 没配或读不到时为空：启动环节时报错，不猜 */
    platform?: string;
}

export const STAGE_RUN_REL = 'scripts/common/stage_run.py';

const real = (p: string | undefined): string | undefined => {
    if (!p || !path.isAbsolute(p)) {
        return undefined;
    }
    try {
        return fs.realpathSync(p);
    } catch {
        return undefined;
    }
};

export function workspaceMode(root: string, env: NodeJS.ProcessEnv = process.env): WorkspaceMode | undefined {
    const workspace = real(env.ACCEL_WORKSPACE);
    if (isolationMode(env) !== 'local' || !workspace || real(root) !== workspace) {
        return undefined;
    }
    const platform = real(env.ACCEL_PLATFORM_ROOT);
    // 没配平台根、而打开的文件夹自己带 stage_run.py：它就是平台检出
    if (platform === workspace || !platform && fs.existsSync(path.join(workspace, STAGE_RUN_REL))) {
        return undefined;
    }
    return { workspace, platform };
}

const quote = (s: string): string => `'${s.split("'").join(`'\\''`)}'`;
const CHECK_TIMEOUT_MS = 60_000;

/**
 * 把一次环节启动换成 stage_run.py 的命令。先 --dry-run：环节没接入工作区模式、参数不合规时在这里就拒绝（带平台给的原因），不起进程。
 * 不带 tool 的启动（flow.py 整网仿真、DSE、SPICE testbench）在工作区里没有对应入口，直接拒绝。
 */
export async function stageRunCommand(mode: WorkspaceMode, tool: ToolCall | undefined, env: NodeJS.ProcessEnv = process.env): Promise<string> {
    if (!tool) {
        throw new Error('Not available in workspace mode (ACCEL_WORKSPACE): only the stages of the flow registry that stage_run.py supports can be started here.');
    }
    if (!mode.platform) {
        throw new Error('Workspace mode (ACCEL_WORKSPACE) needs ACCEL_PLATFORM_ROOT to point at the platform checkout.');
    }
    if (tool.force) {
        throw new Error('Workspace mode (ACCEL_WORKSPACE): stage_run.py has no --force; use a new run id instead.');
    }
    const args = [path.join(mode.platform, STAGE_RUN_REL), '--stage', tool.name, '--run-id', tool.run,
        ...tool.params ? ['--params', JSON.stringify(tool.params)] : [],
        ...tool.design ? ['--design', tool.design] : [], ...tool.spec ? ['--spec', tool.spec] : []];
    await new Promise<void>((resolve, reject) => {
        execFile('python3', [...args, '--dry-run'], { env: { ...env, ACCEL_WORKSPACE: mode.workspace }, timeout: CHECK_TIMEOUT_MS }, (err, _out, stderr) => {
            if (!err) {
                resolve();
                return;
            }
            reject(new Error(`Workspace mode: stage ${tool.name} cannot be started: ${reasonOf(String(stderr)) ?? err.message}`));
        });
    });
    return ['env', `ACCEL_WORKSPACE=${mode.workspace}`, 'python3', ...args].map(quote).join(' ');
}

/** stage_run.py 的拒绝是 stderr 上的一行 JSON {"ok": false, "error": …}；别的输出取最后一行 */
function reasonOf(stderr: string): string | undefined {
    const line = stderr.trim().split('\n').pop();
    if (!line) {
        return undefined;
    }
    try {
        const error = (JSON.parse(line) as { error?: unknown }).error;
        return typeof error === 'string' ? error : line;
    } catch {
        return line;
    }
}
