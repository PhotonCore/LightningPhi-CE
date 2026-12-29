import { ChildProcess, spawn } from './tool-backend/process-runner';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { isolationMode } from './tool-backend/mode';
import { SHELL_SAFE_PATH, dangerousWorkspace, localExecEnabled, locatePhotonicsTools, onPath, resolveInside, runnerPython } from './local-exec';

export { locatePhotonicsTools };

/**
 * 用户内容（网表 / PCell / KLayout 脚本 / 原理图）的执行入口：一律走 dse 的一次性加固容器 U（`photonics-tools.sh sandbox run`，
 * 契约见 accel-dse scripts/common/sandbox/README.md §1）。工作区从不挂进容器：输入经 --input 拷进去，产物在 `<工作区>/runs/<run_id>/`。
 * 这里不再 docker exec 进常驻容器（它曾挂着整个 /data）。
 */

/** U 的退出码：命令自己的退出码；被杀（墙钟 / 配额 / OOM）= 124；沙箱拒绝（输入不合规 / profile 不符 / PDK 非 public）= 125；用法错误 = 64 */
export const EXIT_KILLED = 124;
export const EXIT_REFUSED = 125;

export interface UnitResult {
    run_id: string;
    exit_code: number | null;
    timed_out: boolean;
    oom_killed: boolean;
    killed_reason: string | null;
    wall_s: number | null;
    artifacts: string[];
    dropped: string[];
}

export type SandboxStatus =
    /** 命令退出码 0 */
    | 'ok'
    /** 命令自己失败（退出码非 0，不是 124 / 125） */
    | 'failed'
    /** U 杀掉了它（退出码 124；unit.killed_reason 为 wall_timeout / out_quota / oom） */
    | 'killed'
    /** U 拒绝启动（退出码 125：输入不合规、PDK 非 public、容器配置与 profile 不符） */
    | 'refused'
    /** 起不来（没有 photonics-tools.sh、没有 docker、沙箱模式下禁止起平台进程） */
    | 'unavailable';

export interface SandboxOutcome {
    status: SandboxStatus;
    exitCode: number;
    /** runs/<run_id>/unit.json（U 写的结果；拒绝 / 起不来时没有） */
    unit?: UnitResult;
    /** <工作区>/runs/<run_id> */
    runDir: string;
    stdout: string;
    stderr: string;
    /** 给界面的一句话；ok 时为空 */
    message: string;
    /** 本机直跑时缺的依赖（message 里也写了）；没缺为空 */
    missing?: string[];
}

export interface SandboxRequest {
    /** 工作区根：输入的相对路径以它为准，产物写到它的 runs/<runId>/ */
    workspace: string;
    runId: string;
    /** 相对工作区的文件 / 目录，容器里在 /work/in/<REL>（只读） */
    inputs?: string[];
    /** public 的开源 PDK id（容器里 /pdk/<id>，PDK_ROOT=/pdk）；非 public 会被拒绝（125） */
    pdks?: string[];
    /** 容器里的命令；cwd 是 /work/out */
    argv: string[];
    /** 只能收紧的限额 */
    wallS?: number;
    memory?: string;
    /** 只读挂宿主目录到同一路径的容器路径（gLayout 的 venv）：经 scripts/sandbox_ro_run.py，因为 `sandbox run` 没有对应的命令行开关 */
    roMounts?: string[];
    /** 本机直跑时 PDK 根（缺省取环境变量 PDK_ROOT）；容器里 PDK 固定挂在 /pdk，不用它 */
    pdkRoot?: string;
    /**
     * 本机直跑时：本次调用自己生成的、文本里写了容器路径（/work/in、/work/out、/pdk）的输入文件（相对工作区）；
     * 运行前就地把这些路径换成本机路径。容器里不需要（路径本来就对）。只改调用方刚生成的副本，不要放用户的原文件
     */
    translate?: string[];
    /** photonics-tools.sh 的位置；缺省按 locatePhotonicsTools 找 */
    tools?: string;
}

export const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** 沙箱 run_id（符合 RUN_ID_RE）：同 run_id 会被整体覆盖，所以每次调用唯一，不会碰到调用方自己的 runs/<id> */
export function sandboxRunId(kind: string, key: string): string {
    const h = crypto.createHash('sha1').update(key).digest('hex').slice(0, 8);
    const k = kind.replace(/[^A-Za-z0-9]/g, '').slice(0, 12) || 'u';
    return `sb-${k}-${h}-${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`;
}

/** `photonics-tools.sh sandbox run …` 的参数（不含 bash 与脚本本身） */
export function sandboxArgs(req: SandboxRequest): string[] {
    const a = ['sandbox', 'run', '--workspace', req.workspace, '--run-id', req.runId];
    for (const i of req.inputs ?? []) {
        a.push('--input', i);
    }
    for (const p of req.pdks ?? []) {
        a.push('--pdk', p);
    }
    if (req.wallS) {
        a.push('--wall-s', String(Math.max(1, Math.floor(req.wallS))));
    }
    if (req.memory) {
        a.push('--memory', req.memory);
    }
    a.push('--', ...req.argv);
    return a;
}

/** 完整命令行：[可执行文件, 参数…]；带只读挂载时走 sandbox_ro_run.py（同一契约） */
export function sandboxCommand(req: SandboxRequest, tools: string, uiScripts = path.resolve(__dirname, '..', '..', '..', 'scripts')): string[] {
    if (req.roMounts?.length) {
        const a = sandboxArgs(req);
        const dse = path.join(path.dirname(tools), 'common', 'sandbox');
        return ['python3', path.join(uiScripts, 'sandbox_ro_run.py'), '--sandbox-dir', dse, ...req.roMounts.flatMap(m => ['--ro-mount', m]), ...a.slice(2)];
    }
    return ['bash', tools, ...sandboxArgs(req)];
}

export function parseUnit(text: string): UnitResult | undefined {
    try {
        const j = JSON.parse(text) as Partial<UnitResult>;
        return j && typeof j === 'object' && typeof j.run_id === 'string' ? j as UnitResult : undefined;
    } catch {
        return undefined;
    }
}

export async function readUnit(runDir: string): Promise<UnitResult | undefined> {
    try {
        return parseUnit(await fs.promises.readFile(path.join(runDir, 'unit.json'), 'utf8'));
    } catch {
        return undefined;
    }
}

const KILLED_WHY: Record<string, string> = {
    wall_timeout: 'it ran past the time limit',
    out_quota: 'it wrote more output than the quota allows',
    oom: 'it ran out of memory',
};

/** 退出码 → 状态与给界面的一句话（124 被杀、125 被拒绝要说清原因，不能当普通失败） */
export function classify(code: number, unit: UnitResult | undefined, stderr: string, what: string): { status: SandboxStatus; message: string } {
    if (code === 0) {
        return { status: 'ok', message: '' };
    }
    if (code === EXIT_KILLED) {
        const why = unit?.killed_reason ? KILLED_WHY[unit.killed_reason] ?? unit.killed_reason : 'it hit a sandbox limit';
        return { status: 'killed', message: `${what} was stopped by the sandbox: ${why}.` };
    }
    if (code === EXIT_REFUSED) {
        const line = stderr.split('\n').map(l => l.trim()).filter(Boolean).pop() ?? 'no reason given';
        return { status: 'refused', message: `The sandbox refused to run ${what}: ${line.replace(/^沙箱拒绝：/, '')}` };
    }
    return { status: 'failed', message: `${what} exited with code ${code}.` };
}

const CAP = 1 << 20;

/** 在 U 里跑 req.argv，等它结束。起不来（没有脚本 / docker）也返回 unavailable 而不是抛错，调用方按自己的错误通道处理 */
export function runSandboxed(req: SandboxRequest, what: string, hooks: { onChild?: (c: ChildProcess) => void } = {}): Promise<SandboxOutcome> {
    const runDir = path.join(req.workspace, 'runs', req.runId);
    const unavailable = (message: string): SandboxOutcome => ({ status: 'unavailable', exitCode: -1, runDir, stdout: '', stderr: '', message });
    if (!RUN_ID_RE.test(req.runId)) {
        return Promise.resolve(unavailable(`bad sandbox run id ${req.runId}`));
    }
    // 没有容器（公开版）或设了 EPDA_LOCAL_EXEC=1：本机直接执行；有包装脚本且没设开关时走下面的容器，行为不变
    if (!req.tools && localExecEnabled(req.workspace)) {
        return runLocalUnit(req, what, hooks);
    }
    const tools = req.tools ?? locatePhotonicsTools(req.workspace);
    if (!tools) {
        return Promise.resolve(unavailable(isolationMode() === 'sandbox' ? `Not supported yet in this product: ${what}.`
            : `photonics-tools.sh not found: cannot run ${what} in the sandbox (set LF_PHOTONICS_TOOLS or ACCEL_DSE_ROOT)`));
    }
    const [file, ...args] = sandboxCommand(req, tools);
    return new Promise(resolve => {
        let out = '';
        let err = '';
        let settled = false;
        const finish = async (code: number | null, spawnError?: Error) => {
            if (settled) {
                return;
            }
            settled = true;
            if (spawnError || code === null) {
                resolve(unavailable(`could not start the sandbox for ${what}: ${spawnError?.message ?? 'killed by a signal'}`));
                return;
            }
            const unit = await readUnit(runDir);
            resolve({ ...classify(code, unit, err, what), exitCode: code, unit, runDir, stdout: out, stderr: err });
        };
        let child: ChildProcess;
        try {
            child = spawn(file, args, { cwd: path.dirname(path.dirname(tools)), stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (e) {
            void finish(null, e instanceof Error ? e : new Error(String(e)));
            return;
        }
        hooks.onChild?.(child);
        child.stdout?.on('data', (d: Buffer) => { if (out.length < CAP) { out += d.toString('utf8'); } });
        child.stderr?.on('data', (d: Buffer) => { if (err.length < CAP) { err += d.toString('utf8'); } });
        child.on('error', e => void finish(null, e));
        child.on('close', code => void finish(code));
    });
}

const SKIP_DIRS = new Set(['.git', 'node_modules', 'out', 'runs', '.theia', '__pycache__']);

export interface CollectLimits {
    maxFiles: number;
    maxBytes: number;
}

/**
 * 把 dir 下的普通文件列成相对工作区的路径，作为 --input：U 拒绝软链接 / 硬链接 / FIFO 等并整次拒绝，所以这里先跳过它们（lstat，不跟随），
 * 也跳过 out/ runs/ .git 等大目录。超过 limits 时停在上限（调用方会在日志里看到被截断）。
 */
export async function collectInputs(workspace: string, dir: string, limits: CollectLimits = { maxFiles: 400, maxBytes: 48 << 20 }): Promise<string[]> {
    const files: string[] = [];
    let bytes = 0;
    const walk = async (d: string): Promise<void> => {
        let entries: fs.Dirent[];
        try {
            entries = await fs.promises.readdir(d, { withFileTypes: true });
        } catch {
            return;
        }
        for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
            if (files.length >= limits.maxFiles) {
                return;
            }
            const p = path.join(d, e.name);
            if (e.isDirectory()) {
                if (!SKIP_DIRS.has(e.name)) {
                    await walk(p);
                }
            } else if (e.isFile()) {
                const st = await fs.promises.lstat(p);
                if (st.nlink === 1 && bytes + st.size <= limits.maxBytes) {
                    bytes += st.size;
                    files.push(path.relative(workspace, p));
                }
            }
        }
    };
    await walk(dir);
    return files;
}

/** 一个文件（拒绝软链接 / 硬链接）作为 --input；不合格返回 undefined */
export async function inputFile(workspace: string, file: string): Promise<string | undefined> {
    const rel = path.relative(workspace, file);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
        return undefined;
    }
    try {
        const st = await fs.promises.lstat(file);
        return st.isFile() && st.nlink === 1 ? rel : undefined;
    } catch {
        return undefined;
    }
}

/** 把 runs/<id>/ 里的普通文件拷到 dest（U 已经只收普通文件；这里再 lstat 一遍，不跟随软链接）。names 缺省拷全部（不含 unit.json / sandbox.stdout.txt） */
export async function copyOutputs(runDir: string, dest: string, names?: string[]): Promise<string[]> {
    await fs.promises.mkdir(dest, { recursive: true });
    const copied: string[] = [];
    const walk = async (rel: string): Promise<void> => {
        for (const e of await fs.promises.readdir(path.join(runDir, rel), { withFileTypes: true }).catch(() => [])) {
            const r = path.join(rel, e.name);
            if (e.isDirectory()) {
                await walk(r);
            } else if (e.isFile() && (r !== 'unit.json' && r !== 'sandbox.stdout.txt') && (!names || names.includes(r))) {
                await fs.promises.mkdir(path.dirname(path.join(dest, r)), { recursive: true });
                await fs.promises.copyFile(path.join(runDir, r), path.join(dest, r));
                copied.push(r);
            }
        }
    };
    await walk('');
    return copied;
}

/** 沙箱的产物目录用完即删（runs/ 本身留着：并发的调用可能正在往里建自己的目录） */
export async function removeRun(runDir: string): Promise<void> {
    await fs.promises.rm(runDir, { recursive: true, force: true }).catch(() => undefined);
}

/** 容器里读文件用的路径：工作区相对路径 → /work/in/<REL> */
export const inPath = (rel: string): string => `/work/in/${rel.split(path.sep).join('/')}`;
/**
 * 容器里报回来的文件路径 → 宿主路径：/work/in/… 在工作区里，/pdk/… 在 PDK 根里。其它路径、以及 `..` 走出这两处的返回 undefined
 * （路径来自用户的符号文件，不可信）
 */
export function hostPath(ctr: string, workspace: string, pdkRoot: string): string | undefined {
    const file = path.posix.normalize(ctr);
    for (const [mount, host] of [['/work/in/', workspace], [`${PDK_MOUNT}/`, pdkRoot]]) {
        if (file.startsWith(mount)) {
            return path.join(host, file.slice(mount.length));
        }
    }
    // 本机直跑时工具报回来的已经是宿主路径：只认工作区与 PDK 根之内的
    return [workspace, pdkRoot].some(h => file.startsWith(`${path.posix.normalize(h)}/`)) ? file : undefined;
}
export const OUT_DIR = '/work/out';
export const PDK_MOUNT = '/pdk';

// ---- 本机直跑（没有容器的安装）----

/** 本机直跑的限额（wallS 给了就按它，但不超过上限） */
export const LOCAL_WALL_DEFAULT_S = 600;
export const LOCAL_WALL_MAX_S = 3600;
/** runs/<run_id>/ 里最多写这么多（字节），超了杀掉；LF_LOCAL_EXEC_OUT_MB 可改 */
export const LOCAL_OUT_QUOTA_BYTES = 512 << 20;
const LOCAL_LOG_MAX = 4 << 20;
const TRANSLATE_MAX_BYTES = 16 << 20;
const QUOTA_POLL_MS = 1000;
const KNOWN_TOOLS = ['ngspice', 'klayout', 'xschem', 'yosys', 'openvaf', 'verilator', 'iverilog', 'python3'];

const shq = (v: string): string => `'${v.split("'").join("'\\''")}'`;

export interface LocalMapping {
    workspace: string;
    runDir: string;
    pdkRoot?: string;
    python: string;
}

/**
 * 容器里的路径 → 本机路径：/work/in/<REL> → <工作区>/<REL>（用户的文件原地读，不拷贝），/work/out → runs/<run_id>（也是 cwd），/pdk → PDK_ROOT，
 * /foss/tools/bin/<程序> → PATH 上的程序；`python3` 换成配置的解释器。只做字符串替换：不新增 shell 拼接，参数个数和顺序不变。
 */
export function mapPathsToLocal(text: string, m: LocalMapping): string {
    let out = text
        .replace(/\/work\/in\//g, () => `${m.workspace}/`)
        .replace(/\/work\/out(?![A-Za-z0-9_.-])/g, () => m.runDir)
        .replace(/\/foss\/tools\/bin\//g, '');
    if (m.pdkRoot) {
        out = out.replace(/\/pdk(?![A-Za-z0-9_.-])/g, () => m.pdkRoot!);
    }
    return out;
}

export function mapArgvToLocal(argv: string[], m: LocalMapping): string[] {
    const py = m.python === 'python3' ? undefined : m.python;
    return argv.map(a => {
        let out = mapPathsToLocal(a, m);
        if (py) {
            // 单独成项的 python3，或 `bash -c` 脚本里命令位置上的 python3
            out = out === 'python3' ? py : out.replace(/(^|[\s;&|(])python3(?=\s)/g, (_x, pre: string) => `${pre}${shq(py)}`);
        }
        return out;
    });
}

/** 本机缺哪些可执行程序（argv 的命令本身，以及 `bash -c` 脚本里出现的已知 EDA 工具） */
export async function missingTools(argv: string[], python: string): Promise<string[]> {
    const names = new Set<string>();
    let i = 0;
    while (i < argv.length) {
        const base = path.basename(argv[i]);
        if (base === 'env') {
            i++;
            while (i < argv.length && (argv[i].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[i]) || argv[i - 1] === '-u')) {
                i++;
            }
            continue;
        }
        if ((base === 'bash' || base === 'sh') && argv[i + 1] === '-c' && argv[i + 2] !== undefined) {
            names.add(base);
            for (const t of KNOWN_TOOLS) {
                if (new RegExp(`(^|[\\s;&|(/'"])${t}(?=[\\s'"]|$)`).test(argv[i + 2])) {
                    names.add(t);
                }
            }
        } else {
            names.add(argv[i]);
        }
        break;
    }
    const missing: string[] = [];
    for (const n of names) {
        const bin = n === 'python3' ? python : n;
        if (!await onPath(bin)) {
            missing.push(bin.includes('/') ? `${bin} (file not found or not executable)` : `${bin} (executable not found on PATH)`);
        }
    }
    return missing;
}

function dirBytes(dir: string, limit: number): number {
    let total = 0;
    const walk = (d: string): void => {
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(d, { withFileTypes: true });
        } catch {
            return;
        }
        for (const e of entries) {
            if (total > limit) {
                return;
            }
            const p = path.join(d, e.name);
            if (e.isDirectory()) {
                walk(p);
            } else if (e.isFile()) {
                try {
                    total += fs.lstatSync(p).size;
                } catch {
                    // 刚被删
                }
            }
        }
    };
    walk(dir);
    return total;
}

/** runs/<run_id>/ 里的普通文件（相对路径），不含 unit.json / sandbox.stdout.txt */
async function listArtifacts(runDir: string): Promise<string[]> {
    const out: string[] = [];
    const walk = async (rel: string): Promise<void> => {
        for (const e of await fs.promises.readdir(path.join(runDir, rel), { withFileTypes: true }).catch(() => [])) {
            const r = rel ? `${rel}/${e.name}` : e.name;
            if (e.isDirectory()) {
                await walk(r);
            } else if (e.isFile() && r !== 'unit.json' && r !== 'sandbox.stdout.txt') {
                out.push(r);
            }
        }
    };
    await walk('');
    return out.sort();
}

export interface LocalPrep {
    argv: string[];
    /** 已建好的 runs/<run_id>（空目录） */
    runDir: string;
    workspace: string;
    env: NodeJS.ProcessEnv;
    wallS: number;
    quota: number;
}

export const isLocalPrep = (x: LocalPrep | SandboxOutcome): x is LocalPrep => 'argv' in x;

/**
 * 本机执行 req.argv（契约同 runSandboxed：产物在 <工作区>/runs/<run_id>/，退出码 124 = 被杀、125 = 拒绝，写 unit.json 与 sandbox.stdout.txt）。
 * 没有隔离，所以限制放在能限制的地方：固定 argv 不经 shell 拼接（`bash -c` 的脚本由调用方给，只含加过引号的路径）；工作区不能是系统目录；
 * 输入必须是工作区里解开软链接后仍在工作区的文件；工作区 / 运行目录 / PDK 路径不含 shell 元字符；超时（缺省 600 s，最多 3600 s）、
 * 产物目录配额、输出长度上限；缺依赖时不起进程，直接说缺什么。
 */
export async function prepareLocalUnit(req: SandboxRequest, what: string): Promise<LocalPrep | SandboxOutcome> {
    const nominal = path.join(req.workspace, 'runs', req.runId);
    const result = (status: SandboxStatus, exitCode: number, message: string, extra: Partial<SandboxOutcome> = {}): SandboxOutcome =>
        ({ status, exitCode, runDir: nominal, stdout: '', stderr: '', message, ...extra });
    const refuse = (why: string): SandboxOutcome => result('refused', EXIT_REFUSED, `Refused to run ${what} on this machine: ${why}`);
    if (!RUN_ID_RE.test(req.runId)) {
        return result('unavailable', -1, `bad run id ${req.runId}`);
    }
    if (!path.isAbsolute(req.workspace)) {
        return refuse('the workspace path must be absolute.');
    }
    const danger = dangerousWorkspace(req.workspace);
    if (danger) {
        return refuse(`${danger}.`);
    }
    const workspace = fs.realpathSync(req.workspace);
    for (const f of req.inputs ?? []) {
        if (!resolveInside(workspace, f)) {
            return refuse(`input ${f} is not an existing file or folder inside the workspace.`);
        }
    }
    const python = runnerPython();
    const missing: string[] = [];
    let pdkRoot: string | undefined;
    if (req.pdks?.length) {
        const configured = req.pdkRoot || process.env.PDK_ROOT;
        pdkRoot = configured ? path.resolve(configured) : undefined;
        for (const p of req.pdks) {
            if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(p)) {
                return refuse(`bad PDK id ${p}.`);
            }
            if (!pdkRoot || !fs.existsSync(path.join(pdkRoot, p))) {
                missing.push(`PDK ${p} (set PDK_ROOT to a folder that contains ${p})`);
            }
        }
    }
    const runsDir = path.join(workspace, 'runs');
    const runDir = path.join(runsDir, req.runId);
    for (const p of [workspace, runDir, ...pdkRoot ? [pdkRoot] : []]) {
        if (!SHELL_SAFE_PATH.test(p)) {
            return refuse(`the path ${p} contains characters (spaces, quotes, $ or similar) that are not allowed here; use a plain path.`);
        }
    }
    const mapping: LocalMapping = { workspace, runDir, pdkRoot, python: 'python3' };
    const argv = mapArgvToLocal(req.argv, { ...mapping, python });
    missing.push(...await missingTools(argv, python));
    if (missing.length) {
        return result('unavailable', -1, `Cannot run ${what} on this machine: missing ${missing.join('; ')}.`, { missing });
    }
    try {
        await fs.promises.mkdir(runsDir, { recursive: true });
        if (fs.realpathSync(runsDir) !== runsDir) {
            return refuse('runs/ in the workspace is a link that leaves the workspace.');
        }
        await fs.promises.rm(runDir, { recursive: true, force: true });
        await fs.promises.mkdir(runDir);
    } catch (e) {
        return result('unavailable', -1, `could not create ${nominal}: ${e instanceof Error ? e.message : e}`);
    }
    for (const rel of req.translate ?? []) {
        const file = resolveInside(workspace, rel);
        try {
            if (!file || !(await fs.promises.lstat(file)).isFile() || (await fs.promises.stat(file)).size > TRANSLATE_MAX_BYTES) {
                throw new Error('not a plain file inside the workspace, or too large');
            }
            await fs.promises.writeFile(file, mapPathsToLocal(await fs.promises.readFile(file, 'utf8'), mapping));
        } catch (e) {
            return result('unavailable', -1, `could not prepare ${rel} for ${what}: ${e instanceof Error ? e.message : e}`);
        }
    }
    const wallS = Math.min(Math.max(1, Math.floor(req.wallS ?? LOCAL_WALL_DEFAULT_S)), LOCAL_WALL_MAX_S);
    const quota = Number(process.env.LF_LOCAL_EXEC_OUT_MB) > 0 ? Number(process.env.LF_LOCAL_EXEC_OUT_MB) * (1 << 20) : LOCAL_OUT_QUOTA_BYTES;
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (pdkRoot) {
        env.PDK_ROOT = pdkRoot;
        if (req.pdks!.length === 1) {
            env.PDK = req.pdks![0];
        }
    }
    return { argv, runDir, workspace, env, wallS, quota };
}

/** 在 prepareLocalUnit 的结果上起进程，等它结束（超时 / 配额 / 输出上限见上） */
export async function runLocalUnit(req: SandboxRequest, what: string, hooks: { onChild?: (c: ChildProcess) => void } = {}): Promise<SandboxOutcome> {
    const prep = await prepareLocalUnit(req, what);
    if (!isLocalPrep(prep)) {
        return prep;
    }
    const { argv, runDir, env, wallS, quota } = prep;
    const result = (status: SandboxStatus, exitCode: number, message: string): SandboxOutcome => ({ status, exitCode, runDir, stdout: '', stderr: '', message });
    const started = Date.now();
    return new Promise<SandboxOutcome>(resolve => {
        let out = '';
        let err = '';
        let log = '';
        let reason: 'wall_timeout' | 'out_quota' | undefined;
        let settled = false;
        let timeout: NodeJS.Timeout | undefined;
        let poll: NodeJS.Timeout | undefined;
        let child: ChildProcess | undefined;
        const kill = (why: 'wall_timeout' | 'out_quota'): void => {
            reason ??= why;
            try {
                process.kill(-child!.pid!, 'SIGKILL');
            } catch {
                child?.kill('SIGKILL');
            }
        };
        const finish = async (code: number | null, spawnError?: Error): Promise<void> => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timeout);
            clearInterval(poll);
            if (spawnError) {
                resolve(result('unavailable', -1, `could not start ${what} on this machine: ${spawnError.message}`));
                return;
            }
            const exit = reason ? EXIT_KILLED : code ?? 1;
            await fs.promises.writeFile(path.join(runDir, 'sandbox.stdout.txt'), log).catch(() => undefined);
            const unit: UnitResult = {
                run_id: req.runId, exit_code: exit, timed_out: reason === 'wall_timeout', oom_killed: false, killed_reason: reason ?? null,
                wall_s: Math.round((Date.now() - started) / 100) / 10, artifacts: await listArtifacts(runDir), dropped: [],
            };
            await fs.promises.writeFile(path.join(runDir, 'unit.json'), JSON.stringify(unit)).catch(() => undefined);
            resolve({ ...classify(exit, unit, err, what), exitCode: exit, unit, runDir, stdout: out, stderr: err });
        };
        try {
            child = spawn(argv[0], argv.slice(1), { cwd: runDir, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
        } catch (e) {
            void finish(null, e instanceof Error ? e : new Error(String(e)));
            return;
        }
        hooks.onChild?.(child);
        const take = (d: Buffer, to: 'out' | 'err'): void => {
            const t = d.toString('utf8');
            if (to === 'out' && out.length < CAP) {
                out += t;
            } else if (to === 'err' && err.length < CAP) {
                err += t;
            }
            if (log.length < LOCAL_LOG_MAX) {
                log += t;
            }
        };
        child.stdout?.on('data', (d: Buffer) => take(d, 'out'));
        child.stderr?.on('data', (d: Buffer) => take(d, 'err'));
        child.on('error', e => void finish(null, e));
        child.on('close', code => void finish(code));
        timeout = setTimeout(() => kill('wall_timeout'), wallS * 1000);
        poll = setInterval(() => {
            if (dirBytes(runDir, quota) > quota) {
                kill('out_quota');
            }
        }, QUOTA_POLL_MS);
    });
}
