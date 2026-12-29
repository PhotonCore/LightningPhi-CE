import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from './tool-backend/process-runner';
import { isolationMode } from './tool-backend/mode';
import { sandboxHooks } from './tool-backend/sandbox-hooks';

/**
 * 本机直跑（没有容器的安装，如开源社区版）：
 *  - 流程环节：注册表命令以 `scripts/photonics-tools.sh exec ` 开头的环节（容器里执行）改成直接在本机起：去掉前缀，`python3` 换成配置的解释器；
 *    起之前先查本机依赖（klayout / ngspice / iverilog、Python 包），缺什么报什么。与 accel-dse 的 scripts/common/stage_tools.py 同一套规则。
 *  - 用户内容（网表 / PCell / KLayout 脚本 / xschem 渲染）：analog-sandbox.ts 的 runSandboxed 在这种安装里改走 runLocalUnit（同文件），
 *    本文件只放两边共用的判断与路径限制。
 * 启用条件：EPDA_LOCAL_EXEC=1，或者找不到 photonics-tools.sh；有包装脚本且未设开关时一切照旧。sandbox 模式永不启用。
 * 本机直跑没有任何隔离：被起的进程以运行 IDE 的操作系统账号权限执行，见 docs/SECURITY-local.md。
 */

export const LOCAL_EXEC_ENV = 'EPDA_LOCAL_EXEC';
/** 环节驱动用的 Python 解释器（与 pic/common/siepic/driver.py 选 runner 的规则一致） */
export const RUNNER_PY_ENV = 'EPDA_SIEPIC_PYTHON';
export const WRAPPER = 'scripts/photonics-tools.sh';
export const WRAPPER_PREFIX = `${WRAPPER} exec `;
const DEFAULT_RUNNER_PY = '/photonics/venv/bin/python';

/** 可以本机直跑的环节（同 stage_tools.LOCAL_STAGES） */
export const LOCAL_STAGES: readonly string[] = ['siepic_drc', 'siepic_verify', 'siepic_netlist', 'siepic_sim', 'ring_sweep', 'param_search', 'pds_build', 'sequencer', 'amplifier'];
const DEFAULT_BINS: readonly string[] = ['klayout'];
const DEFAULT_MODULES: readonly string[] = ['klayout', 'SiEPIC', 'siepic_ebeam_pdk', 'opics', 'numpy', 'yaml', 'defusedxml'];
/** 环节 → [可执行程序, Python 包]；不在表里的用上面两项 */
const NEEDS: Record<string, readonly [readonly string[], readonly string[]]> = {
    pds_build: [[], ['gdsfactory']],
    sequencer: [['iverilog'], []],
    amplifier: [['ngspice'], []],
};

/** photonics-tools.sh：LF_PHOTONICS_TOOLS，其次工作区的 scripts/，其次 ACCEL_DSE_ROOT 检出 */
export function locatePhotonicsTools(workspace?: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
    const candidates = [
        env.LF_PHOTONICS_TOOLS,
        workspace && path.isAbsolute(workspace) ? path.join(workspace, 'scripts', 'photonics-tools.sh') : undefined,
        env.ACCEL_DSE_ROOT ? path.join(env.ACCEL_DSE_ROOT, 'scripts', 'photonics-tools.sh') : undefined,
    ];
    return candidates.find((c): c is string => !!c && fs.existsSync(c));
}

/**
 * 这次要不要本机直跑：local 模式，并且 EPDA_LOCAL_EXEC=1；或者没设开关、找不到包装脚本、且这是没有沙箱绑定的安装（公开版）。
 * 带沙箱绑定的安装（私有仓）没设开关时一切照旧：缺包装脚本仍然报 unavailable，不悄悄改成本机执行。EPDA_LOCAL_EXEC=0 强制关。
 */
export function localExecEnabled(workspace: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
    if (isolationMode(env) !== 'local' || env[LOCAL_EXEC_ENV] === '0') {
        return false;
    }
    return env[LOCAL_EXEC_ENV] === '1' || !sandboxHooks() && !locatePhotonicsTools(workspace, env);
}

/** 环节驱动的解释器：EPDA_SIEPIC_PYTHON，其次 /photonics/venv/bin/python（有的话），否则 PATH 上的 python3 */
export function runnerPython(env: NodeJS.ProcessEnv = process.env): string {
    return env[RUNNER_PY_ENV] || (fs.existsSync(DEFAULT_RUNNER_PY) ? DEFAULT_RUNNER_PY : 'python3');
}

const shq = (s: string): string => `'${s.split("'").join(`'\\''`)}'`;
const PY_AT_START = /^((?:env(?:\s+[A-Za-z_][A-Za-z0-9_]*=\S*)+\s+)?)python3(\s)/;

/**
 * 注册表命令 → 本机命令：去掉容器包装前缀；命令是 python3 开头（可带 `env K=V …`）时把 python3 换成解释器。
 * 解释器就是 `python3` 时原样不动。只在“去了前缀”或环节在 LOCAL_STAGES 里时调用。
 */
export function localCommand(command: string, python: string = runnerPython()): string {
    const stripped = command.startsWith(WRAPPER_PREFIX) ? command.slice(WRAPPER_PREFIX.length) : command;
    return python === 'python3' ? stripped : stripped.replace(PY_AT_START, (_m, env: string, sp: string) => `${env}${shq(python)}${sp}`);
}

/**
 * 给人看的命令（审批框等）：本机直跑时就是 planLocalStage 将要起的命令（去掉容器包装前缀、换上解释器），
 * 不然显示注册表里的容器包装命令，这条命令在没有 scripts/photonics-tools.sh 的安装里并不存在。
 * 不查依赖、不起进程；不走本机直跑（私有仓有包装脚本且没设开关）时原样返回。
 */
export function localDisplayCommand(root: string, command: string, stage: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
    if (!localExecEnabled(root, env) || !(command.startsWith(WRAPPER_PREFIX) || stage && LOCAL_STAGES.includes(stage))) {
        return command;
    }
    return localCommand(command, runnerPython(env));
}

export interface LocalPlan {
    command: string;
    /** 起子进程时额外设的环境变量（param_search 的采样点同样不经容器包装） */
    env: Record<string, string>;
}

/** 本机依赖里缺什么（人读的短句；空 = 都在）。可执行程序用登录 shell 的 PATH 查（环节就是 bash -lc 起的），Python 包用解释器自己查 */
export async function missingFor(stage: string | undefined, python: string = runnerPython(), env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
    const [bins, mods] = stage && NEEDS[stage] ? NEEDS[stage] : [DEFAULT_BINS, DEFAULT_MODULES];
    const missing: string[] = [];
    for (const b of bins) {
        if (!await onPath(b, env)) {
            missing.push(`${b} (executable not found on PATH)`);
        }
    }
    if (mods.length) {
        missing.push(...await missingModules(python, mods, env));
    }
    return missing;
}

function sh(script: string, args: string[], env: NodeJS.ProcessEnv, timeout: number): Promise<{ code: number | null; out: string; err: string }> {
    return new Promise(resolve => {
        execFile('bash', ['-lc', script, '_', ...args], { env, timeout, maxBuffer: 1 << 20 }, (e, stdout, stderr) => {
            const code = !e ? 0 : typeof (e as NodeJS.ErrnoException).code === 'number' ? (e as unknown as { code: number }).code : null;
            resolve({ code, out: String(stdout), err: String(stderr) });
        });
    });
}

/** 命令名（不含 /）是否在登录 shell 的 PATH 上；含 / 的按路径查可执行位 */
export async function onPath(bin: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
    if (!/^[A-Za-z0-9_.+/-]+$/.test(bin)) {
        return false;
    }
    if (bin.includes('/')) {
        try {
            await fs.promises.access(bin, fs.constants.X_OK);
            return true;
        } catch {
            return false;
        }
    }
    return (await sh('command -v -- "$1"', [bin], env, 20_000)).code === 0;
}

const MODULE_CACHE_MS = 30_000;
const moduleCache = new Map<string, number>();

async function missingModules(python: string, mods: readonly string[], env: NodeJS.ProcessEnv): Promise<string[]> {
    const key = `${python}\0${env.PATH}\0${mods.join(',')}`;
    const at = moduleCache.get(key);
    if (at !== undefined && Date.now() - at < MODULE_CACHE_MS) {
        return [];
    }
    const code = `import importlib.util as u;print(' '.join(m for m in ${JSON.stringify(mods)} if u.find_spec(m) is None))`;
    const r = await sh('exec "$1" -I -c "$2"', [python, code], env, 60_000);
    if (r.code !== 0) {
        return [`Python interpreter ${python} cannot start (${r.err.trim().split('\n').pop() || `exit ${r.code}`}); set ${RUNNER_PY_ENV}`];
    }
    const miss = r.out.split(/\s+/).filter(Boolean);
    if (!miss.length) {
        moduleCache.set(key, Date.now());
    }
    return miss.map(m => `Python package ${m} (not importable by ${python}; set ${RUNNER_PY_ENV} to an interpreter that has it)`);
}

export class MissingDependencyError extends Error {
    constructor(readonly missing: string[], what: string) {
        super(`Cannot run ${what} on this machine: missing ${missing.join('; ')}.`);
        this.name = 'MissingDependencyError';
    }
}

/**
 * FlowProcesses 起环节前：本机直跑的话换命令并查依赖。command 带容器前缀、或环节在 LOCAL_STAGES 里才处理，其余命令原样返回（plan 为 undefined）。
 * 缺依赖抛 MissingDependencyError（不起进程）。
 */
export async function planLocalStage(root: string, command: string, stage: string | undefined, env: NodeJS.ProcessEnv = process.env): Promise<LocalPlan | undefined> {
    if (!localExecEnabled(root, env)) {
        return undefined;
    }
    const prefixed = command.startsWith(WRAPPER_PREFIX);
    if (!prefixed && !(stage && LOCAL_STAGES.includes(stage))) {
        return undefined;
    }
    const python = runnerPython(env);
    const missing = await missingFor(stage, python, env);
    if (missing.length) {
        throw new MissingDependencyError(missing, `stage ${stage ?? command.slice(WRAPPER_PREFIX.length).split(/\s+/)[0]}`);
    }
    return { command: localCommand(command, python), env: { [LOCAL_EXEC_ENV]: '1' } };
}

// ---- 路径限制 ----

const SYSTEM_EXACT = ['/', '/home', '/root', '/tmp', '/var', '/opt', '/srv', '/mnt', '/media', '/usr/local'];
const SYSTEM_TREES = ['/etc', '/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/boot', '/dev', '/proc', '/sys', '/run'];

/** 不能当工作区的位置（根、家目录本身、系统目录）：本机直跑会在工作区里建 runs/ 并写日志，工作区选错会写进这些地方 */
export function dangerousWorkspace(workspace: string): string | undefined {
    let real: string;
    try {
        real = fs.realpathSync(workspace);
    } catch {
        return `${workspace} does not exist`;
    }
    const home = (() => { try { return fs.realpathSync(os.homedir()); } catch { return os.homedir(); } })();
    if (SYSTEM_EXACT.includes(real) || real === home || SYSTEM_TREES.some(t => real === t || real.startsWith(`${t}/`))) {
        return `${real} is a system directory or your home directory itself, not a project workspace`;
    }
    return undefined;
}

/** 相对路径：非空、不绝对、没有 .. / NUL / 反斜杠 */
export function isPlainRel(rel: string): boolean {
    return !!rel && !path.isAbsolute(rel) && !rel.includes('\0') && !rel.includes('\\') && !rel.split('/').some(s => s === '..');
}

/** rel（相对 root）解开软链接后仍在 root 里并且存在；返回真实路径，否则 undefined */
export function resolveInside(root: string, rel: string): string | undefined {
    if (!isPlainRel(rel)) {
        return undefined;
    }
    try {
        const realRoot = fs.realpathSync(root);
        const real = fs.realpathSync(path.join(realRoot, rel));
        return real === realRoot || real.startsWith(realRoot + path.sep) ? real : undefined;
    } catch {
        return undefined;
    }
}

/** 本机直跑要把路径写进 `bash -c` 脚本里：不含空白、引号、$、反引号、反斜杠、分号等 shell 元字符才放行 */
export const SHELL_SAFE_PATH = /^[A-Za-z0-9_@%+=:,./~-]+$/;
