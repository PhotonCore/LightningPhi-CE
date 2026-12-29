import { ChildProcess, spawn } from './tool-backend/process-runner';
import * as fs from 'fs';
import * as path from 'path';
import { injectable } from '@theia/core/shared/inversify';
import { ToolCall } from './tool-backend/types';
import { stageRunCommand, workspaceMode } from './workspace-mode';
import { dangerousWorkspace, planLocalStage } from './local-exec';
import { SandboxRequest, isLocalPrep, prepareLocalUnit } from './analog-sandbox';
import { StageRaw, parseStageRaw, stepStatusOf } from '../common/run-stage';

/** 本机直跑时一个环节的日志最多这么多 MB（LF_LOCAL_EXEC_LOG_MB 可改） */
const LOCAL_LOG_MB = 256;
const LOG_POLL_MS = 3000;

function localLogBytes(): number {
    return (Number(process.env.LF_LOCAL_EXEC_LOG_MB) > 0 ? Number(process.env.LF_LOCAL_EXEC_LOG_MB) : LOCAL_LOG_MB) * (1 << 20);
}

export type EndStatus = 'done' | 'failed' | 'stopped';

interface Launched {
    child: ChildProcess;
    started: number;
    stopped: boolean;
    /** 本机直跑时输出超限被杀 */
    overflow?: boolean;
    /** 本机直跑时超过墙钟上限被杀 */
    timedOut?: boolean;
    /** 进程结束的时间和原因（还在跑时为空） */
    ended?: { at: number; status: EndStatus; message?: string };
}

/**
 * IDE 从 accel-dse 仓库启动的流程进程（flow.py 的 dse / sim / rtl 环节……），LightningDSE 和 Simulation 共用。
 * 同一个 key 同时只跑一个；detached 自成进程组，Stop 时连同它拉起的子进程（容器里的脚本）一起结束。
 */
@injectable()
export class FlowProcesses {

    protected readonly launched = new Map<string, Launched>();
    /** 本机直跑时量日志大小的间隔（单测改小） */
    protected readonly logPollMs: number = LOG_POLL_MS;

    /**
     * onExit：进程退出后、记为结束之前等它做完（收尾：把沙箱里的产物拷回来之类）；它抛错只记在结束信息里，不影响状态
     */
    async start(key: string, root: string, command: string, logFile: string, what: string, env?: Record<string, string>, tool?: ToolCall,
        onExit?: (code: number | null, signal: NodeJS.Signals | null, stopped: boolean) => Promise<void>, wallMs?: number): Promise<void> {
        const mode = workspaceMode(root);
        let limits: { logBytes: number } | undefined = wallMs ? { logBytes: localLogBytes() } : undefined;
        if (mode) {
            command = await stageRunCommand(mode, tool);
        } else {
            // 本机直跑（没有容器的安装，或设了 EPDA_LOCAL_EXEC=1）：去掉容器前缀、换解释器、先查依赖；有包装脚本且没设开关时 plan 为空，命令原样
            const plan = await planLocalStage(root, command, tool?.name);
            if (plan) {
                const danger = dangerousWorkspace(root);
                if (danger) {
                    throw new Error(`Refused to run ${what} on this machine: ${danger}.`);
                }
                command = plan.command;
                env = { ...env, ...plan.env };
                limits = { logBytes: localLogBytes() };
            }
        }
        const cur = this.launched.get(key);
        if (cur && !cur.ended) {
            throw new Error(`${what} is already in progress.`);
        }
        await fs.promises.mkdir(path.dirname(logFile), { recursive: true });
        const log = await fs.promises.open(logFile, 'w');
        const child = spawn('bash', ['-lc', command], { cwd: root, detached: true, stdio: ['ignore', log.fd, log.fd], ...env ? { env: { ...process.env, ...env } } : {} });
        const entry: Launched = { child, started: Date.now(), stopped: false };
        this.launched.set(key, entry);
        // 本机直跑的输出上限：日志是子进程直接写的文件，隔几秒量一下，超了杀整个进程组
        const cap = limits && setInterval(() => {
            fs.promises.stat(logFile).then(st => {
                if (st.size > limits!.logBytes && !entry.ended && !entry.overflow) {
                    entry.overflow = true;
                    this.kill(entry, 'SIGKILL');
                }
            }, () => undefined);
        }, this.logPollMs);
        cap?.unref();
        const wall = wallMs ? setTimeout(() => {
            if (!entry.ended) {
                entry.timedOut = true;
                this.kill(entry, 'SIGKILL');
            }
        }, wallMs) : undefined;
        const end = (status: EndStatus, message?: string) => {
            if (!entry.ended) {
                entry.ended = { at: Date.now(), status, message };
            }
        };
        child.on('error', e => end('failed', `Failed to start: ${e.message}`));
        child.on('exit', (code, signal) => {
            clearInterval(cap);
            clearTimeout(wall);
            const finish = (extra?: string) => entry.timedOut ? end('failed', `${what} was stopped after ${Math.round(wallMs! / 1000)} s (time limit); see ${path.basename(logFile)}.`)
                : entry.overflow ? end('failed', `${what} was stopped because its log grew past ${Math.round(limits!.logBytes / (1 << 20))} MB; see ${path.basename(logFile)}.`)
                : entry.stopped ? end('stopped', 'Stopped from the IDE.')
                : code === 0 && !extra ? end('done') : end('failed', extra ?? `${what} exited with ${signal ?? `code ${code}`}; see ${path.basename(logFile)}.`);
            if (!onExit) {
                finish();
                return;
            }
            onExit(code, signal, entry.stopped).then(() => finish(), e => finish(`${what} finished but its results could not be collected: ${e instanceof Error ? e.message : String(e)}`));
        });
        // 监听全部挂好之后才能 await：子进程可能在这段时间里就退出了，晚挂的监听收不到 exit，状态会一直停在 running
        await log.close();
    }

    /**
     * 本机直跑一次“用户内容”单元（不经容器的 ngspice 等）：先按 analog-sandbox 的本机规则校验并建好 runs/<run_id>（缺依赖 / 路径不合规时抛错、不起进程），
     * 再同 start 一样起一个可停止、可查询的进程；墙钟与日志大小有上限。
     */
    async startLocalUnit(key: string, req: SandboxRequest, logFile: string, what: string,
        onExit?: (code: number | null, signal: NodeJS.Signals | null, stopped: boolean) => Promise<void>): Promise<void> {
        const cur = this.launched.get(key);
        if (cur && !cur.ended) {
            throw new Error(`${what} is already in progress.`);
        }
        const prep = await prepareLocalUnit(req, what);
        if (!isLocalPrep(prep)) {
            throw new Error(prep.message);
        }
        const q = (x: string) => `'${x.split("'").join("'\\''")}'`;
        const env = Object.fromEntries(['PDK_ROOT', 'PDK'].filter(k => prep.env[k] !== undefined).map(k => [k, prep.env[k]!]));
        await this.start(key, prep.workspace, `exec ${prep.argv.map(q).join(' ')}`, logFile, what, env, undefined, onExit, prep.wallS * 1000);
    }

    stop(key: string): boolean {
        const entry = this.launched.get(key);
        if (!entry?.child.pid || entry.ended) {
            return false;
        }
        entry.stopped = true;
        this.kill(entry, 'SIGTERM');
        return true;
    }

    protected kill(entry: Launched, signal: NodeJS.Signals): void {
        try {
            process.kill(-entry.child.pid!, signal);
        } catch {
            entry.child.kill(signal);
        }
    }

    isRunning(key: string): boolean {
        const entry = this.launched.get(key);
        return !!entry && !entry.ended;
    }

    get(key: string): { started: number; ended?: { at: number; status: EndStatus; message?: string } } | undefined {
        const e = this.launched.get(key);
        return e && { started: e.started, ended: e.ended };
    }
}

/** stage.json 的 status → 界面的状态（pending：第 5 层在等算力机）；不认识 / 缺失按 running */
export function stageStatus(s: string | undefined): 'running' | 'pending' | 'done' | 'failed' | 'stopped' {
    switch (stepStatusOf(s)) {
        case 'ok': return 'done';
        case 'failed': return 'failed';
        case 'skipped': return 'stopped';
        case 'pending': return 'pending';
        default: return 'running';
    }
}

/** 读并解析一个 stage.json（宽松：文件不在、坏 JSON、顶层不是对象都返回 undefined；status 不检查，交给 stageStatus） */
export async function readStageFile<T extends StageRaw = StageRaw>(file: string): Promise<T | undefined> {
    try {
        return parseStageRaw<T>(await fs.promises.readFile(file, 'utf8'));
    } catch {
        return undefined;
    }
}
