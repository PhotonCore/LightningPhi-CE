import * as cp from 'child_process';
import { PassThrough, Writable } from 'stream';
import { isolationMode } from './mode';
import { ToolBackendError } from './types';

/**
 * IDE 后端里唯一允许 import child_process 的地方（tool-backend/spawn-guard.spec.ts 逐文件核对）。
 * 进程分三类：
 *  - platform（本文件的 execFile / spawn）：起平台上的脚本 / python / docker。LF_ISOLATION=sandbox 时一律拒绝——S 里没有平台脚本，
 *    要平台干活只能走 tools.sock（SandboxFlowProcesses）；每次调用都读当前模式，没有可被绕开的缓存。
 *  - git-identity（`gitIdentity`）：只读 / 写 / 删工作区仓库本地配置里的 user.name、user.email（设置里的“Git 署名”）。
 *    参数全部在本文件里写死，调用方只能给“哪个仓库、哪一项、值”；不开放任意 git 子命令，两种模式下都一样。
 *  - control（`control`）：只给无头 agentic harness / 判分器 CLI（node/agentic/，不在 IDE 后端的 DI 模块里），不随模式变化。
 *  - image（`spawnImagePython`）：S 镜像自带的程序，目前只有版图查看器的 python 环境（kweb + klayout）。
 *    解释器路径由调用方按镜像内固定位置给出，这里核对它在 vendor/kweb-venv 里；新增要改本文件并过评审。
 */
export type { ChildProcess } from 'child_process';

/**
 * 被拒绝的调用与“命令不存在”走同一条路：回调收到 err / 子进程发 'error' 再 'close'，调用方原有的失败处理照常生效。
 * 子进程带空的 stdin / stdout / stderr（真 spawn 失败时也有）：调用方在同一 tick 里 `child.stdout.on(...)` 不会因 null 抛错；
 * 没人听 'error' 时不发它（否则变成整个后端的未捕获异常），只发 'close'。
 */
function denied(what: string, cb?: unknown): cp.ChildProcess {
    const err = new ToolBackendError('denied', `${what} is not available in sandbox mode: the IDE sandbox has no platform scripts, and platform tools are reachable only through tools.sock.`);
    const child = new cp.ChildProcess();
    child.stdin = new Writable({ write: (_c, _e, done) => done() });
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    process.nextTick(() => {
        if (typeof cb === 'function') {
            (cb as (e: Error, out: string, err: string) => void)(err, '', '');
        } else if (child.listenerCount('error') > 0) {
            child.emit('error', err);
        }
        child.stdout?.push(null);
        child.stderr?.push(null);
        child.emit('close', -2, null);
    });
    return child;
}

export const execFile = ((file: string, ...rest: unknown[]) => {
    if (isolationMode() === 'sandbox') {
        return denied(`Running "${file}"`, rest.find(a => typeof a === 'function'));
    }
    return (cp.execFile as (...a: unknown[]) => cp.ChildProcess)(file, ...rest);
}) as unknown as typeof cp.execFile;

export const spawn = ((command: string, ...rest: unknown[]) => {
    if (isolationMode() === 'sandbox') {
        return denied(`Running "${command}"`);
    }
    return (cp.spawn as (...a: unknown[]) => cp.ChildProcess)(command, ...rest);
}) as unknown as typeof cp.spawn;

/** image 类：只起版图查看器自带的解释器（<应用根>/vendor/kweb-venv/bin/python），两种模式下都一样 */
export function spawnImagePython(python: string, args: string[]): cp.ChildProcess {
    if (!python.endsWith('/vendor/kweb-venv/bin/python') && isolationMode() === 'sandbox') {
        return denied(`Running "${python}"`);
    }
    return cp.spawn(python, args, { stdio: ['ignore', 'pipe', 'pipe'] });
}

/** 仅限 node/agentic/（无头 CLI）；IDE 后端的任何模块都不得用，spawn-guard.spec.ts 核对 */
export const control = { execFile: cp.execFile, spawn: cp.spawn };


/** Git 署名只能动这两项；键名是常量，不接受调用方给的字符串 */
export const GIT_IDENTITY_KEYS = ['user.name', 'user.email'] as const;
export type GitIdentityKey = typeof GIT_IDENTITY_KEYS[number];
export type GitIdentityOp =
    | { op: 'get'; key: GitIdentityKey; scope: 'local' | 'effective' }
    | { op: 'set'; key: GitIdentityKey; value: string }
    | { op: 'unset'; key: GitIdentityKey };

export interface GitIdentityResult { code: number | null; stdout: string }

/** 把操作译成固定的 git 参数（导出给单测）：值前面有 `--`，以 `-` 开头的值也只是值 */
export function gitIdentityArgs(root: string, o: GitIdentityOp): string[] {
    if (!GIT_IDENTITY_KEYS.includes(o.key)) {
        throw new Error(`git identity: unsupported key ${String(o.key)}`);
    }
    if (o.op === 'get') {
        return ['-C', root, 'config', ...(o.scope === 'local' ? ['--local'] : []), '--get', '--', o.key];
    }
    if (o.op === 'set') {
        if (typeof o.value !== 'string' || !o.value || o.value.length > 256 || /[\u0000-\u001f\u007f]/.test(o.value)) {
            throw new Error('git identity: invalid value');
        }
        return ['-C', root, 'config', '--local', '--', o.key, o.value];
    }
    return ['-C', root, 'config', '--local', '--unset-all', '--', o.key];
}

export function gitIdentity(root: string, o: GitIdentityOp): Promise<GitIdentityResult> {
    const args = gitIdentityArgs(root, o);
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CONFIG_PARAMETERS']) {
        delete env[k];
    }
    return new Promise(resolve => {
        cp.execFile('git', args, { timeout: 15_000, maxBuffer: 1 << 20, env }, (err, stdout) => {
            const code = !err ? 0 : typeof (err as NodeJS.ErrnoException).code === 'number' ? (err as unknown as { code: number }).code : null;
            resolve({ code, stdout: String(stdout) });
        });
    });
}
