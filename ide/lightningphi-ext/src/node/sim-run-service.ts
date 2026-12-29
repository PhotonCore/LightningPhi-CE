import { newRunId } from '../common/flow-stages';
import { runPath } from './run-path';
import * as fs from 'fs';
import * as path from 'path';
import { inject, injectable } from '@theia/core/shared/inversify';
import { WorkspaceIndexServiceImpl } from './workspace-index-service';
import { netlistXschem } from './xschem-render';
import { compareModel, generateModelDraft } from './model-draft';
import { FlowArtifact, FlowStage, FlowStatus, KNOWN_INPUTS, ModelCompare, ModelDraft, ModelDraftResult, OutputCompare, SimInput, SimLaunch, SimRun, SimRunService, SpiceTestbench, TierCheck, TierResult, spiceKey } from '../common/sim-run-protocol';
import { IndexKind } from '../common/workspace-index-protocol';
import { chipForFile } from '../common/chips';
import { StageRaw } from '../common/run-stage';
import { isolationMode } from './tool-backend/mode';
import { requireSandboxHooks } from './tool-backend/sandbox-hooks';
import { FlowProcesses, readStageFile, stageStatus } from './flow-process';
import { SandboxRequest } from './analog-sandbox';
import { readChips, resolvePdkRoot } from './chips-node';
import { SPICE_STAGE, finalizeSpiceRun, prepareSpiceRun } from './spice-run';
import { spiceToolCall } from './spice-tool';
import { ExecStarter } from './tool-backend/types';
import { classify, copyOutputs, locatePhotonicsTools, parseUnit, removeRun, sandboxCommand } from './analog-sandbox';
import { localExecEnabled } from './local-exec';
import { FLOW_STAGES_PATH } from '../common/flow-stages';
import { workspaceMode } from './workspace-mode';

const SPICE_EXT = /\.(spice|sp|cir)$/i;
const SCH_EXT = /\.sch$/i;
/** 找 testbench 时跳过的目录 */
const SKIP_DIRS = new Set(['out', 'node_modules', 'build', 'dist', '__pycache__', 'venv', '.venv']);

const readJson = async <T>(file: string): Promise<T | undefined> => {
    try {
        return JSON.parse(await fs.promises.readFile(file, 'utf8')) as T;
    } catch {
        return undefined;
    }
};

interface RawStage extends StageRaw {
    artifacts?: FlowArtifact[];
    waveform?: { signals?: string[]; span?: number };
}

interface RawRun {
    kind?: string;
    testbench?: string;
    chip?: string;
    pdk?: string;
    name?: string;
    created?: string;
    target?: string;
    design?: string;
    git?: { commit?: string; subject?: string; dirty?: boolean };
    stages?: Array<{ name: string; status?: string }>;
}

/** stage.json 里有的数字写成了字符串（tier5_compile_sec 等，DSE 待修）：都按数读 */
const num = (v: unknown): number | undefined => {
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
    return isFinite(n) ? n : undefined;
};
const bool = (v: unknown): boolean | undefined => typeof v === 'boolean' ? v : undefined;

/**
 * 读 accel-dse 运行目录里的整网仿真（sim / rtl 环节），把各层结果整理成对照表；
 * 从 IDE 启动 flow.py（进程由 FlowProcesses 管，和 LightningDSE 共用）。
 */
@injectable()
export class SimRunServiceImpl implements SimRunService {

    @inject(WorkspaceIndexServiceImpl)
    protected readonly fileIndex!: WorkspaceIndexServiceImpl;

    @inject(FlowProcesses)
    protected readonly processes!: FlowProcesses;

    /** IDE 起的 ngspice 运行：testbench → 环节目录 */

    async listRuns(root: string): Promise<SimRun[]> {
        const runsDir = runPath(root);
        let names: string[] = [];
        try {
            names = (await fs.promises.readdir(runsDir, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => e.name);
        } catch {
            return [];
        }
        const out: SimRun[] = [];
        for (const id of names) {
            const dir = path.join(runsDir, id);
            if (fs.existsSync(path.join(dir, SPICE_STAGE))) {
                out.push(await this.readSpiceRun(dir));
                continue;
            }
            if (!fs.existsSync(path.join(dir, 'sim')) && !fs.existsSync(path.join(dir, 'rtl'))) {
                continue;
            }
            out.push(await this.readRun(root, dir));
        }
        return out.sort((a, b) => (b.created ?? b.id).localeCompare(a.created ?? a.id));
    }

    protected async readRun(root: string, dir: string): Promise<SimRun> {
        const run = await readJson<RawRun>(path.join(dir, 'run.json')) ?? {};
        const sim = await this.readStage(dir, 'sim');
        const rtl = await this.readStage(dir, 'rtl');
        const design = run.design ?? (sim?.params.design as string | undefined) ?? (rtl?.params.design as string | undefined);
        // workload 以设计点文件里写的为准（run.json / sim 的 target 可能记的是缺省值，DSE 待修）
        const designJson = design ? await readJson<{ workload?: string }>(path.isAbsolute(design) ? design : path.join(root, design)) : undefined;
        const target = run.target;
        const workload = designJson?.workload ?? target?.split('/').pop();
        const recorded = (sim?.params.input ?? rtl?.params.input) as Partial<SimInput> | undefined;
        const input: SimInput = recorded && typeof recorded === 'object' && recorded.kind
            ? { kind: recorded.kind === 'real' || recorded.kind === 'synthetic' ? recorded.kind : 'unknown', seed: num(recorded.seed), detail: recorded.detail, recorded: true }
            : workload && KNOWN_INPUTS[workload] ? { ...KNOWN_INPUTS[workload], recorded: false } : { kind: 'unknown', recorded: false };
        // sim / rtl 环节的 stopped 只来自 stage.json 的 skipped（stageStatus），IDE Stop 的结束只改写 spice 环节；
        // 运行级汇总不让 skipped 拖成 stopped：不参与汇总，全部 skipped 时没有任何环节跑过，枚举里没有 planned，用 pending
        const statuses = [sim, rtl].filter((s): s is FlowStage => !!s).map(s => s.status).filter(s => s !== 'stopped');
        const status: FlowStatus = !statuses.length ? 'pending' : statuses.includes('failed') ? 'failed' : statuses.includes('running') ? 'running'
            : statuses.includes('pending') ? 'pending' : 'done';
        return {
            id: path.basename(dir), kind: 'flow', dir, name: run.name, created: run.created ?? sim?.started ?? rtl?.started,
            design, workload, target, input, status, stages: { sim, rtl }, tiers: this.tiers(sim, rtl), git: run.git,
            rtl: fs.existsSync(path.join(dir, 'export', 'core.sv')) ? path.join(dir, 'export', 'core.sv') : undefined,
        };
    }

    /** ngspice 运行：跑完了先收尾（解析 .meas、转 VCD）；IDE 起的进程没写退出码就结束了（Stop、容器没起），记为停止 / 失败 */
    protected async readSpiceRun(dir: string): Promise<SimRun> {
        const run = await readJson<RawRun>(path.join(dir, 'run.json')) ?? {};
        await finalizeSpiceRun(dir);
        let stage = await this.readStage(dir, SPICE_STAGE);
        const ended = run.testbench ? this.processes.get(`sim:${spiceKey(run.testbench)}`) : undefined;
        if (stage?.status === 'running' && ended?.ended && ended.started <= Date.parse(stage.started ?? '') + 5000 && !fs.existsSync(path.join(dir, SPICE_STAGE, 'exit'))) {
            stage = { ...stage, status: ended.ended.status === 'stopped' ? 'stopped' : 'failed', error: ended.ended.message };
        }
        const measures = Object.entries(stage?.metrics ?? {}).map(([name, v]) => ({ name, value: typeof v === 'number' ? v : null }));
        const vcd = path.join(dir, SPICE_STAGE, 'out.vcd');
        const wf = (await readStageFile<RawStage>(path.join(dir, SPICE_STAGE, 'stage.json')))?.waveform;
        return {
            id: path.basename(dir), kind: 'spice', dir, name: run.name, created: run.created ?? stage?.started,
            input: { kind: 'unknown', recorded: false }, status: stage?.status ?? 'running', stages: { spice: stage }, tiers: [],
            spice: { testbench: run.testbench ?? '?', chip: run.chip, pdk: run.pdk, measures,
                waveform: fs.existsSync(vcd) ? vcd : undefined, signals: wf?.signals, span: wf?.span,
                modelDraft: await readJson<ModelDraft>(path.join(dir, SPICE_STAGE, 'model-draft.json')),
                modelCompare: await readJson<ModelCompare>(path.join(dir, SPICE_STAGE, 'model-compare.json')) },
        };
    }

    protected async readStage(dir: string, name: 'sim' | 'rtl' | 'spice'): Promise<FlowStage | undefined> {
        const raw = await readStageFile<RawStage>(path.join(dir, name, 'stage.json'));
        if (!raw) {
            return fs.existsSync(path.join(dir, name)) ? { name, status: 'running', params: {}, metrics: {}, artifacts: [] } : undefined;
        }
        return {
            name, status: stageStatus(raw.status), started: raw.started, finished: raw.finished ?? undefined, elapsed: raw.elapsed_s,
            params: raw.params ?? {}, metrics: raw.metrics ?? {}, artifacts: Array.isArray(raw.artifacts) ? raw.artifacts : [],
            log: raw.log, error: raw.error ?? undefined,
        };
    }

    /** 各层一行：第 1–4 层取 sim 环节，第 5 层取 rtl 环节；比对的判定照搬 stage.json */
    protected tiers(sim: FlowStage | undefined, rtl: FlowStage | undefined): TierResult[] {
        const out: TierResult[] = [];
        const m = sim?.metrics ?? {};
        const ran = new Set(((sim?.params.tiers as number[] | undefined) ?? []));
        const simState = (has: boolean): TierResult['state'] => !sim ? 'absent'
            : sim.status === 'running' ? 'running' : sim.status === 'failed' && !has ? 'failed' : has ? 'ok' : 'absent';
        const check = (kind: TierCheck['kind'], against: number, ok: boolean | undefined, value?: number): TierCheck[] =>
            ok === undefined && value === undefined ? [] : [{ kind, against, ok, value }];
        const withMismatch = (t: TierResult): TierResult => t.state === 'ok' && t.checks.some(c => c.ok === false) ? { ...t, state: 'mismatch' } : t;

        const t1 = num(m.tier1_cycles);
        out.push({ tier: 1, stage: 'sim', state: simState(t1 !== undefined), cycles: t1, checks: [] });
        const t2 = num(m.tier2_cycles);
        out.push(withMismatch({ tier: 2, stage: 'sim', state: simState(t2 !== undefined), cycles: t2, seconds: num(m.tier2_s),
            checks: check('cycles', 1, t1 !== undefined && t2 !== undefined ? t1 === t2 : undefined) }));
        const t3 = num(m.tier3_cycles);
        const t3note = typeof m.tier3_note === 'string' ? m.tier3_note : undefined;
        out.push(t3 === undefined && sim && sim.status !== 'running' && (t3note || (ran.size && !ran.has(3)))
            ? { tier: 3, stage: 'sim', state: 'skipped', checks: [], note: t3note ?? 'not run for this design' }
            : withMismatch({ tier: 3, stage: 'sim', state: simState(t3 !== undefined), cycles: t3, seconds: num(m.tier3_s),
                checks: [...check('bits', 2, bool(m.tier3_bit_exact)), ...check('cycles', 1, t1 !== undefined && t3 !== undefined ? t1 === t3 : undefined)] }));
        const t4 = num(m.tier4_cycles);
        out.push(withMismatch({ tier: 4, stage: 'sim', state: simState(t4 !== undefined), cycles: t4, seconds: num(m.tier4_s), stalls: num(m.tier4_stalls),
            checks: [...check('bits', 2, bool(m.bit_exact)), ...check('delta', 1, undefined, num(m.tier4_vs_tier1))] }));

        const r = rtl?.metrics ?? {};
        const t5 = num(r.tier5_cycles);
        const t4ref = t4 ?? num(r.tier4_cycles);
        const t5state: TierResult['state'] = !rtl ? 'absent' : rtl.status === 'pending' ? 'pending' : rtl.status === 'running' ? 'running'
            : rtl.status === 'failed' ? 'failed' : t5 !== undefined ? 'ok' : 'absent';
        const sec5 = num(r.tier5_sim_sec);
        out.push(withMismatch({ tier: 5, stage: 'rtl', state: t5state, cycles: t5, seconds: sec5, compileSeconds: num(r.tier5_compile_sec), stalls: num(r.tier5_stalls),
            checks: [...check('bits', 2, bool(r.bit_exact)), ...check('cycles', 4, bool(r.tier5_equals_tier4) ?? (t5 !== undefined && t4ref !== undefined ? t5 === t4ref : undefined))],
            note: rtl?.status === 'pending' ? (typeof r.pending_work === 'string' ? `waiting for the compute host (${r.pending_work})` : 'waiting for the compute host')
                : rtl?.status === 'failed' ? rtl.error : undefined }));
        return out;
    }

    async readText(file: string, offset = 0, maxBytes = 256 * 1024): Promise<{ text: string; size: number }> {
        let size = 0;
        try {
            size = (await fs.promises.stat(file)).size;
        } catch {
            return { text: '', size: 0 };
        }
        // 只要尾部：从 offset 读到结尾，超过 maxBytes 时只给最后 maxBytes
        const start = Math.max(offset, size - maxBytes);
        if (start >= size) {
            return { text: '', size };
        }
        const fd = await fs.promises.open(file, 'r');
        try {
            const buf = Buffer.alloc(size - start);
            await fd.read(buf, 0, buf.length, start);
            return { text: buf.toString('utf8'), size };
        } finally {
            await fd.close();
        }
    }

    async compareOutputs(runDir: string): Promise<OutputCompare[]> {
        const ref = path.join(runDir, 'sim', 'tier2_out.npy');
        const others: Array<[string, string]> = [['T3', path.join(runDir, 'sim', 'tier3_out.npy')], ['T4', path.join(runDir, 'sim', 'tier4_out.npy')],
            ['T5', path.join(runDir, 'rtl', 'tier5_out.npy')]];
        const present = others.filter(([, f]) => fs.existsSync(f));
        if (!present.length) {
            return [];
        }
        let base: NpyArray;
        try {
            base = readNpy(await fs.promises.readFile(ref));
        } catch (e) {
            return present.map(([a]) => ({ a, b: 'T2', error: `tier2_out.npy: ${e instanceof Error ? e.message : e}` }));
        }
        const out: OutputCompare[] = [];
        for (const [a, file] of present) {
            try {
                const arr = readNpy(await fs.promises.readFile(file));
                if (arr.shape.join('x') !== base.shape.join('x')) {
                    out.push({ a, b: 'T2', shape: arr.shape, dtype: arr.dtype, error: `shape ${arr.shape.join('×')} vs ${base.shape.join('×')}` });
                    continue;
                }
                let mismatches = 0;
                let maxAbs = 0;
                let firstIdx = -1;
                for (let i = 0; i < arr.data.length; i++) {
                    const d = Math.abs(arr.data[i] - base.data[i]);
                    if (d !== 0) {
                        mismatches++;
                        maxAbs = Math.max(maxAbs, d);
                        if (firstIdx < 0) {
                            firstIdx = i;
                        }
                    }
                }
                out.push({ a, b: 'T2', shape: arr.shape, dtype: arr.dtype, elements: arr.data.length, mismatches, maxAbs,
                    first: firstIdx < 0 ? undefined : unravel(firstIdx, arr.shape) });
            } catch (e) {
                out.push({ a, b: 'T2', error: e instanceof Error ? e.message : String(e) });
            }
        }
        return out;
    }

    async flowRegistryText(root?: string): Promise<string | undefined> {
        if (isolationMode() === 'sandbox') {
            return requireSandboxHooks().registryText();
        }
        const mode = root ? workspaceMode(root) : undefined;
        // 读不到返回空串（界面显示注册表不合格），不回落到工作区里的文件
        return mode && fs.promises.readFile(path.join(mode.platform ?? '', FLOW_STAGES_PATH), 'utf8').catch(() => '');
    }

    async start(launch: SimLaunch): Promise<void> {
        await this.processes.start(`sim:${launch.key}`, launch.root, launch.command, launch.log, launch.what ?? 'A simulation run for this design point', undefined, launch.tool);
    }

    /**
     * 测试平台：从工作区索引取 SPICE 网表和 Xschem 原理图（#29），跳过生成目录，
     * 再看内容里有没有分析语句（按修改时间缓存）
     */
    async testbenches(root: string): Promise<SpiceTestbench[]> {
        const { config } = await readChips(root);
        const out: SpiceTestbench[] = [];
        // 产品形态（沙箱）下不列 .sch 测试平台（M1 不含，M2 另做）；开发模式照旧
        const kinds: IndexKind[] = isolationMode() === 'sandbox' ? ['spice'] : ['spice', 'xschem'];
        for (const f of await this.fileIndex.query([root], kinds)) {
            const rel = path.relative(root, f.file);
            const dirs = rel.split(path.sep).slice(0, -1);
            const schematic = f.kind === 'xschem';
            if ((!schematic && !SPICE_EXT.test(f.file)) || dirs.length > 6 || dirs.some(d => SKIP_DIRS.has(d)) || !await this.isTestbenchCached(f.file, f.mtime)) {
                continue;
            }
            const chip = chipForFile(config, rel);
            out.push({ file: f.file, rel, chip: chip?.name, pdk: chip?.pdk, ...(schematic ? { schematic } : {}) });
        }
        return out.sort((a, b) => a.rel.localeCompare(b.rel));
    }

    protected readonly testbenchCache = new Map<string, { mtime: number; tb: boolean }>();

    protected async isTestbenchCached(file: string, mtime: number): Promise<boolean> {
        const hit = this.testbenchCache.get(file);
        if (hit?.mtime === mtime) {
            return hit.tb;
        }
        const tb = await isTestbench(file);
        this.testbenchCache.set(file, { mtime, tb });
        return tb;
    }

    async startSpice(root: string, rel: string, pdkRootIn?: string): Promise<string> {
        const pdkRoot = resolvePdkRoot(pdkRootIn);
        const key = `sim:${spiceKey(rel)}`;
        if (this.processes.isRunning(key)) {
            throw new Error(`${rel} is already running.`);
        }
        const source = path.join(root, rel);
        const sandbox = isolationMode() === 'sandbox';
        const { config } = await readChips(root);
        const chip = chipForFile(config, rel);
        const now = new Date();
        const schematic = SCH_EXT.test(rel);
        const name = path.basename(rel).replace(schematic ? SCH_EXT : SPICE_EXT, '');
        const id = newRunId(`spice-${name}`, now)!;
        const dir = runPath(root, id);
        const stageDir = path.join(dir, SPICE_STAGE);
        // 原理图测试平台：先用 xschem 生成网表，失败就不启动 ngspice，运行目录也不留
        let testbench = source;
        if (schematic) {
            const r = await netlistXschem(source, path.join(stageDir, 'netlist'), [root], pdkRoot);
            if (r.error || !r.netlist) {
                await fs.promises.rm(dir, { recursive: true, force: true });
                throw new Error(`Netlisting ${rel} with xschem failed: ${r.error ?? 'no netlist'}`);
            }
            testbench = r.netlist;
        }
        // 没有容器（公开版）或设了 EPDA_LOCAL_EXEC=1：ngspice 直接在本机起（analog-sandbox.ts 的本机直跑），不需要 photonics-tools.sh
        const local = !sandbox && localExecEnabled(root);
        const tools = sandbox || local ? undefined : locatePhotonicsTools(root);
        if (!sandbox && !local && !tools) {
            await fs.promises.rm(dir, { recursive: true, force: true });
            throw new Error('photonics-tools.sh not found: ngspice runs in the sandbox (scripts/photonics-tools.sh sandbox), set LF_PHOTONICS_TOOLS or ACCEL_DSE_ROOT.');
        }
        let unit: SandboxRequest;
        try {
            unit = await prepareSpiceRun(root, stageDir, testbench, chip?.pdk, pdkRoot, path.dirname(source));
        } catch (e) {
            await fs.promises.rm(dir, { recursive: true, force: true });
            throw new Error(`Could not prepare ${rel} for the sandbox: ${e instanceof Error ? e.message : e}`);
        }
        await fs.promises.writeFile(path.join(dir, 'run.json'), JSON.stringify({
            schema: 1, kind: 'spice', name, created: now.toISOString(), testbench: rel, chip: chip?.name, pdk: chip?.pdk,
            ...(schematic ? { schematic: true, netlist: path.relative(dir, testbench) } : {}),
            stages: [{ name: SPICE_STAGE, status: 'running' }],
        }, undefined, 1));
        await fs.promises.writeFile(path.join(stageDir, 'stage.json'), JSON.stringify({
            schema: 1, stage: SPICE_STAGE, status: 'running', started: now.toISOString(), params: { testbench: rel, pdk: chip?.pdk, sandbox: unit.runId },
        }, undefined, 1));
        const runDir = path.join(unit.workspace, 'runs', unit.runId);
        if (sandbox) {
            const launchLog = path.join(stageDir, 'launch.log');
            try {
                const call = await spiceToolCall(unit, stageDir, chip?.pdk);
                await (this.processes as unknown as ExecStarter).startExec(key, call, `ngspice for ${rel}`, async exit => {
                    await fs.promises.writeFile(launchLog, `${exit.message}\n`);
                    await collectSpiceRun(runDir, stageDir, exit.code, exit.stopped);
                });
            } catch (e) {
                await fs.promises.rm(dir, { recursive: true, force: true });
                throw e;
            }
            return id;
        }
        if (local) {
            try {
                await this.processes.startLocalUnit(key, unit, path.join(stageDir, 'launch.log'), `ngspice for ${rel}`, (code, _signal, stopped) => collectSpiceRun(runDir, stageDir, code, stopped));
            } catch (e) {
                await fs.promises.rm(dir, { recursive: true, force: true });
                throw e;
            }
            return id;
        }
        const q = (x: string) => `'${x.replace(/'/g, `'\\''`)}'`;
        await this.processes.start(key, root, sandboxCommand(unit, tools!).map(q).join(' '), path.join(stageDir, 'launch.log'), `ngspice for ${rel}`, undefined, undefined,
            (code, _signal, stopped) => collectSpiceRun(runDir, stageDir, code, stopped));
        return id;
    }

    async modelDraft(root: string, runId: string, force?: boolean): Promise<ModelDraftResult> {
        if (!/^[\w.-]+$/.test(runId)) {
            return { error: `bad run id: ${runId}` };
        }
        try {
            return await generateModelDraft(root, runPath(root, runId), !!force);
        } catch (e) {
            return { error: e instanceof Error ? e.message : String(e) };
        }
    }

    async compareModel(root: string, runId: string, pdkRootIn?: string): Promise<ModelCompare> {
        const pdkRoot = resolvePdkRoot(pdkRootIn);
        if (!/^[\w.-]+$/.test(runId)) {
            return { module: '?', at: new Date().toISOString(), signals: [], measures: [], error: `bad run id: ${runId}` };
        }
        try {
            return await compareModel(root, runPath(root, runId), pdkRoot);
        } catch (e) {
            return { module: '?', at: new Date().toISOString(), signals: [], measures: [], error: e instanceof Error ? e.message : String(e) };
        }
    }

    async stop(key: string): Promise<boolean> {
        // 沙箱的命令行收到 SIGTERM 会 docker kill 它的容器，不需要再进容器按进程名找
        return this.processes.stop(`sim:${key}`);
    }

    async isRunning(key: string): Promise<boolean> {
        return this.processes.isRunning(`sim:${key}`);
    }

    async ended(key: string): Promise<{ status: FlowStatus; message?: string } | undefined> {
        return this.processes.get(`sim:${key}`)?.ended;
    }
}

/**
 * ngspice 的沙箱运行结束后：把 runs/<沙箱 id>/ 里的产物拷回 out/runs/<id>/spice/，沙箱的结果存成 sandbox.json；
 * 容器里的脚本没来得及写 exit（被杀 / 被拒绝 / 用户 Stop）时由这里补，收尾（finalizeSpiceRun）才认得出这次运行已经结束，并把原因写进 ngspice.log
 */
async function collectSpiceRun(runDir: string, stageDir: string, code: number | null, stopped: boolean): Promise<void> {
    await copyOutputs(runDir, stageDir).catch(() => []);
    const unitText = await fs.promises.readFile(path.join(runDir, 'unit.json'), 'utf8').catch(() => '');
    if (unitText) {
        await fs.promises.writeFile(path.join(stageDir, 'sandbox.json'), unitText);
    }
    await removeRun(runDir);
    if (fs.existsSync(path.join(stageDir, 'exit'))) {
        return;
    }
    const exit = stopped ? 143 : code ?? 1;
    const verdict = classify(exit, parseUnit(unitText), await fs.promises.readFile(path.join(stageDir, 'launch.log'), 'utf8').catch(() => ''), 'ngspice');
    await fs.promises.appendFile(path.join(stageDir, 'ngspice.log'), `${stopped ? 'Error: stopped from the IDE' : `Error: ${verdict.message}`}\n`);
    await fs.promises.writeFile(path.join(stageDir, 'exit'), `${exit}\n`);
}

/** 含分析语句（或 .control 段）的才算 testbench，只有 .subckt / 模型的库文件不算 */
async function isTestbench(file: string): Promise<boolean> {
    try {
        const fd = await fs.promises.open(file, 'r');
        try {
            const buf = Buffer.alloc(256 * 1024);
            const { bytesRead } = await fd.read(buf, 0, buf.length, 0);
            // 原理图里分析语句写在 code 块的 value 里，可能紧跟在 value=" 后面
            return /(^|value=")\s*\.(tran|dc|ac|op|noise|sp|pz|control)\b/im.test(buf.toString('utf8', 0, bytesRead));
        } finally {
            await fd.close();
        }
    } catch {
        return false;
    }
}

interface NpyArray {
    dtype: string;
    shape: number[];
    data: Float64Array;
}

/** 读 .npy（v1 / v2 / v3，小端或单字节的整数和浮点，C 顺序）成 Float64Array */
export function readNpy(buf: Buffer): NpyArray {
    if (buf.length < 10 || buf.readUInt8(0) !== 0x93 || buf.toString('latin1', 1, 6) !== 'NUMPY') {
        throw new Error('not an .npy file');
    }
    const major = buf.readUInt8(6);
    const headerLen = major === 1 ? buf.readUInt16LE(8) : buf.readUInt32LE(8);
    const headerStart = major === 1 ? 10 : 12;
    const header = buf.toString('latin1', headerStart, headerStart + headerLen);
    const descr = /'descr':\s*'([^']+)'/.exec(header)?.[1];
    const fortran = /'fortran_order':\s*True/.test(header);
    const shape = (/'shape':\s*\(([^)]*)\)/.exec(header)?.[1] ?? '').split(',').map(s => s.trim()).filter(Boolean).map(Number);
    if (!descr) {
        throw new Error('npy header without descr');
    }
    if (fortran) {
        throw new Error('Fortran-order arrays are not supported');
    }
    const kind = descr.slice(-2, -1);
    const bytes = Number(descr.slice(-1));
    if (descr[0] === '>' && bytes > 1) {
        throw new Error(`big-endian dtype ${descr} is not supported`);
    }
    const n = shape.reduce((a, b) => a * b, 1);
    const off = headerStart + headerLen;
    const data = new Float64Array(n);
    const read: Record<string, (o: number) => number> = {
        i1: o => buf.readInt8(o), u1: o => buf.readUInt8(o), i2: o => buf.readInt16LE(o), u2: o => buf.readUInt16LE(o),
        i4: o => buf.readInt32LE(o), u4: o => buf.readUInt32LE(o), i8: o => Number(buf.readBigInt64LE(o)), u8: o => Number(buf.readBigUInt64LE(o)),
        f4: o => buf.readFloatLE(o), f8: o => buf.readDoubleLE(o), b1: o => buf.readUInt8(o),
    };
    const r = read[`${kind}${bytes}`];
    if (!r) {
        throw new Error(`unsupported dtype ${descr}`);
    }
    if (buf.length < off + n * bytes) {
        throw new Error('truncated .npy file');
    }
    for (let i = 0; i < n; i++) {
        data[i] = r(off + i * bytes);
    }
    return { dtype: descr, shape, data };
}

function unravel(i: number, shape: number[]): number[] {
    const idx: number[] = [];
    for (let k = shape.length - 1; k >= 0; k--) {
        idx.unshift(i % shape[k]);
        i = Math.floor(i / shape[k]);
    }
    return idx;
}
