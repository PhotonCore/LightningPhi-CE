import { execFile } from './tool-backend/process-runner';
import * as fs from 'fs';
import * as path from 'path';
import { PdsResult, PdsTask } from '../common/pds-protocol';
import { PyJson, pickSha } from './py-canonical';

/**
 * 与 accel-dse `pic/common/ring_flow.py` 的 solve_hash 逐字节一致：template + 全部 params，去掉只画图的 electrodes.*（只留 implant_keepout_um）。
 * 派生几何（半径 / 耦合段 / 间隙）由这些输入决定；哈希对不上就必须完整重算（mlir-accel-dse-v2 ）。
 */
const SOLVE_ELECTRODE_KEYS = ['implant_keepout_um'];

/** 工作区里有 pic 环节重画入口的模板 → 入口脚本（相对工作区根）；脚本不在的工作区仍走 gdsfactory 通用库 */
export const PIC_FLOW_ENTRY = 'pic/common/run_ring.sh';
export const PIC_FLOW_TEMPLATES: ReadonlySet<string> = new Set(['ring_filter', 'ring_modulator']);

export function picSolveHash(taskJsonText: string): string {
    return pickSha(taskJsonText, root => {
        const params = root.get('params');
        if (!(params instanceof Map) || !root.has('template')) {
            throw new Error('task.json has no template / params');
        }
        const p = new Map(params);
        const el = p.get('electrodes');
        if (el instanceof Map) {
            p.set('electrodes', new Map([...el].filter(([k]) => SOLVE_ELECTRODE_KEYS.includes(k))) as PyJson);
        }
        return new Map<string, PyJson>([['template', root.get('template')!], ['params', p]]);
    });
}

export interface PicStale {
    stale: boolean;
    /** 过期的是派生几何：只改版图尺寸的 Generate 救不了，要完整重算 */
    needsFullRerun: boolean;
}

/**
 * 器件结果是否比 task.json 旧。pic 环节的结果（有 geometry.solve_hash）看哈希；其余（gdsfactory 通用库）看 result 里记的 template / params。
 * pic 模板的结果没有 geometry（旧版）同样要完整重算。
 */
export function picStale(taskText: string, task: PdsTask, result: PdsResult): PicStale {
    const hash = result.geometry?.solve_hash;
    if (hash || (task.template && PIC_FLOW_TEMPLATES.has(task.template) && result.template === undefined)) {
        let want: string | undefined;
        try {
            want = picSolveHash(taskText);
        } catch {
            return { stale: false, needsFullRerun: false };
        }
        const stale = hash !== want;
        return { stale, needsFullRerun: stale };
    }
    const stale = task.template !== result.template || JSON.stringify(task.params ?? {}) !== JSON.stringify(result.params ?? {});
    return { stale, needsFullRerun: false };
}

export interface ExecResult { code: number | null; stdout: string; stderr: string; spawnError?: string }
export type ExecFn = (file: string, args: string[], cwd: string) => Promise<ExecResult>;

const STAGE_TIMEOUT_MS = 10 * 60 * 1000;

export const execFileDefault: ExecFn = (file, args, cwd) => new Promise(resolve => {
    execFile(file, args, { cwd, timeout: STAGE_TIMEOUT_MS, maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
        if (!err) {
            resolve({ code: 0, stdout, stderr });
            return;
        }
        const e = err as NodeJS.ErrnoException;
        resolve({ code: typeof e.code === 'number' ? e.code : null, stdout, stderr, spawnError: typeof e.code === 'number' ? undefined : e.message });
    });
});

export const picFlowAvailable = (root: string, task: PdsTask): boolean =>
    !!task.template && PIC_FLOW_TEMPLATES.has(task.template) && fs.existsSync(path.join(root, PIC_FLOW_ENTRY));

export interface PicStageOutcome {
    /** GDS 已按当前 task.json 重画（退出码 0 或 1） */
    ok: boolean;
    error?: string;
    needsFullRerun?: boolean;
    drcViolations?: number;
}

/** ring_flow 的 stdout 是 container entrypoint 的 [INFO] 行 + 缩进的 JSON + 脚本末尾的“产物 ->”行；取行首 `{` 到行首 `}` 那一段 */
export function parseStageJson(stdout: string): { drc_violations?: number } | undefined {
    const m = /^\{$[\s\S]*?^\}$/m.exec(stdout);
    if (!m) {
        return undefined;
    }
    try {
        return JSON.parse(m[0]);
    } catch {
        return undefined;
    }
}

const lastLine = (s: string): string => s.trim().split('\n').filter(l => l.trim() && !/^\[INFO\]/.test(l)).pop() ?? '';

/**
 * 跑 `pic/common/run_ring.sh <device> --stage gds`（只重画 GDS + lyp，不跑求解）。退出码：0 画好；1 画好但 DRC 有违例；2 派生几何过期，需要完整重算（什么都没写）。
 */
export async function runPicGdsStage(root: string, device: string, exec: ExecFn = execFileDefault): Promise<PicStageOutcome> {
    const r = await exec('bash', [path.join(root, PIC_FLOW_ENTRY), device, '--stage', 'gds'], root);
    if (r.code === 2) {
        return { ok: false, needsFullRerun: true, error: `A full pic flow re-run is required (pic/common/run_ring.sh ${device}): ${lastLine(r.stderr) || 'the derived geometry is out of date'}` };
    }
    if (r.code === 0 || r.code === 1) {
        return { ok: true, drcViolations: parseStageJson(r.stdout)?.drc_violations ?? (r.code === 1 ? undefined : 0) };
    }
    return { ok: false, error: r.spawnError ?? (lastLine(r.stderr) || lastLine(r.stdout) || `${PIC_FLOW_ENTRY} exited with code ${r.code}`) };
}
