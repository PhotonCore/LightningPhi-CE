/**
 * sandbox 模式（S 容器）下的版图查看与检查：
 *  - kweb 用 S 镜像自带的 python 环境起在 S 回环上，只读工作区里的版图 / 图层属性 / 报告文件；
 *  - DRC / LVS 走 tools.sock 的 `drc` / `lvs` 工具（在 U 里跑），PDK 的规则文件不进 S；
 *    结果放回版图旁边，文件名与本机模式一致，界面照常读。
 */
import * as fs from 'fs';
import * as path from 'path';
import { ToolBackend, ToolResult } from './tool-backend/types';
import { spawnImagePython } from './tool-backend/process-runner';
import { copyOutputs, removeRun, sandboxRunId } from './analog-sandbox';

/** tools.sock 的 drc / lvs 按 IHP 的 run_drc.py / run_lvs.py 目录与参数调用；其他 PDK 的脚本位置或参数不同 */
export const SANDBOX_CHECK_PDKS = ['ihp-sg13g2'];
const CHECK_WALL_S = 600;

/** S 的工作区根（与 SandboxLayoutContribution 同一口径） */
export const sandboxWorkspace = (env: NodeJS.ProcessEnv = process.env): string => env.LF_WORKSPACE || env.EPDA_WORKSPACE || '/workspace';

/** file 解开软链接后是否是 root 里的普通文件 */
export function insideWorkspace(file: string, root: string = sandboxWorkspace()): boolean {
    try {
        const real = fs.realpathSync(file);
        return real.startsWith(fs.realpathSync(root) + path.sep) && fs.statSync(real).isFile();
    } catch {
        return false;
    }
}

/**
 * 接在 kweb 启动脚本里：kweb 的 file / layer_props / rdb 参数是“根目录 / 参数”，绝对路径能指到任何地方，
 * websocket 握手也不经过 IDE 的 express 路由，所以在 ASGI 层对 http 和 websocket 一起拦。
 */
export function kwebGuardScript(root: string): string[] {
    return [
        'from urllib.parse import parse_qs as _parse_qs',
        `_ROOT = os.path.realpath(${JSON.stringify(root)})`,
        '_KEYS = {"file": (".gds", ".gds2", ".gdsii", ".gds.gz", ".oas", ".oasis"), "layer_props": (".lyp",), "rdb": (".lyrdb", ".rdb")}',
        'def _allowed(v, ext):',
        '    r = os.path.realpath(os.path.join("/", v))',
        '    return r.startswith(_ROOT + os.sep) and r.lower().endswith(ext) and os.path.isfile(r)',
        'def _guard(app):',
        '    async def run(scope, receive, send):',
        '        if scope["type"] in ("http", "websocket"):',
        '            q = _parse_qs(scope.get("query_string", b"").decode("utf-8", "replace"))',
        '            if any(not _allowed(v, ext) for k, ext in _KEYS.items() for v in q.get(k, [])):',
        '                if scope["type"] == "websocket":',
        '                    await send({"type": "websocket.close", "code": 1008})',
        '                    return',
        '                await send({"type": "http.response.start", "status": 403, "headers": [(b"content-type", b"text/plain")]})',
        '                await send({"type": "http.response.body", "body": b"only files in the workspace can be viewed"})',
        '                return',
        '        await app(scope, receive, send)',
        '    return run',
    ];
}

export interface CheckTarget {
    backend: ToolBackend;
    workspace: string;
    /** 版图（绝对路径） */
    file: string;
    pdk: string;
    top: string;
}

/** 工作区相对路径；不是工作区里的普通文件就抛错 */
function workspaceRel(workspace: string, file: string): string {
    if (!insideWorkspace(file, workspace) || fs.lstatSync(file).isSymbolicLink()) {
        throw new Error(`${path.basename(file)} must be a plain file inside the workspace (no symbolic links) to be checked.`);
    }
    return path.relative(fs.realpathSync(workspace), fs.realpathSync(file)).split(path.sep).join('/');
}

async function runCheck(t: CheckTarget, name: 'drc' | 'lvs', extra: Record<string, unknown>): Promise<{ result: ToolResult; runDir: string; log: string }> {
    if (!SANDBOX_CHECK_PDKS.includes(t.pdk)) {
        throw new Error(`${name.toUpperCase()} is only available for ${SANDBOX_CHECK_PDKS.join(', ')} here; this layout uses ${t.pdk}.`);
    }
    const run = sandboxRunId(name, t.file);
    const result = await t.backend.call({ name, run, params: { gds: workspaceRel(t.workspace, t.file), topcell: t.top, pdk: [t.pdk], wall_s: CHECK_WALL_S, ...extra } });
    const runDir = path.join(t.workspace, 'runs', run);
    const log = await fs.promises.readFile(path.join(runDir, 'sandbox.stdout.txt'), 'utf8').catch(() => '');
    return { result, runDir, log };
}

const tail = (text: string): string => text.trim().split('\n').slice(-3).join('\n');

function checkFailed(name: string, result: ToolResult, log: string): Error {
    const why = result.error ?? (result.status === 'failed' ? `exit ${result.exit_code}` : `${result.status}${result.killed_reason ? ` (${result.killed_reason})` : ''}`);
    return new Error(`KLayout ${name} failed: ${why}${log ? `: ${tail(log)}` : ''}`);
}

/** 跑 DRC，把标记库写到 report、日志写到 logFile；跑不出结果抛错 */
export async function sandboxDrc(t: CheckTarget, report: string, logFile: string): Promise<void> {
    await fs.promises.rm(report, { force: true });
    const { result, runDir, log } = await runCheck(t, 'drc', {});
    try {
        await fs.promises.writeFile(logFile, log);
        const found = result.artifacts.filter(a => a.endsWith('.lyrdb') && !a.includes('/'));
        const full = found.length === 1 ? found[0] : found.find(a => a.endsWith('_full.lyrdb'));
        // run_drc.py 有违规时也退出 1：此时以它自己打印的结论为准，其余失败（超时、崩溃、被杀）一律不算有结果
        const completed = result.status === 'ok' || result.status === 'failed' && /DRC Check Failed/.test(log);
        if (!full || !completed) {
            throw checkFailed('DRC', result, log);
        }
        await copyRegular(path.join(runDir, full), report);
    } finally {
        await removeRun(runDir);
    }
}

/** 跑 LVS，并用 S 镜像里的 klayout 把 .lvsdb 整理成 dir/lvs.json 与 dir/lvs.lyrdb；日志写 dir/lvs.log */
export async function sandboxLvs(t: CheckTarget, netlist: string, dir: string, reportScript: string, python: string): Promise<void> {
    const { result, runDir, log } = await runCheck(t, 'lvs', { netlist: workspaceRel(t.workspace, netlist) });
    try {
        const logFile = path.join(dir, 'lvs.log');
        await fs.promises.writeFile(logFile, log);
        const db = result.artifacts.find(a => a.endsWith('.lvsdb') && !a.includes('/'));
        if (!db || result.status !== 'ok' && result.status !== 'failed') {
            throw checkFailed('LVS', result, log);
        }
        await copyOutputs(runDir, dir, [db]);
        const code = await new Promise<number | null>(resolve => {
            let out = '';
            const child = spawnImagePython(python, [reportScript, path.join(dir, db), path.join(dir, 'lvs.json'), path.join(dir, 'lvs.lyrdb')]);
            const timer = setTimeout(() => child.kill('SIGKILL'), CHECK_WALL_S * 1000);
            child.stdout?.on('data', d => out = (out + d).slice(-4000));
            child.stderr?.on('data', d => out = (out + d).slice(-4000));
            child.on('error', () => resolve(null));
            child.on('close', c => {
                clearTimeout(timer);
                fs.promises.appendFile(logFile, out).then(() => resolve(c), () => resolve(c));
            });
        });
        if (code !== 0) {
            throw checkFailed('LVS', result, await fs.promises.readFile(logFile, 'utf8'));
        }
    } finally {
        await removeRun(runDir);
    }
}

/** 只拷普通文件（不跟随软链接），目标先删 */
async function copyRegular(src: string, dest: string): Promise<void> {
    if (!(await fs.promises.lstat(src)).isFile()) {
        throw new Error(`${path.basename(src)} is not a regular file`);
    }
    await fs.promises.rm(dest, { force: true });
    await fs.promises.copyFile(src, dest);
}
