import { runPath } from './run-path';
import * as fs from 'fs';
import * as path from 'path';
import { injectable } from '@theia/core/shared/inversify';
import {
    ChainRun, ChainStageRun, IDE_DIR, LOCAL_STATE, LocalState, SESSIONS_INDEX, SessionChain, SessionsIndex, WorkspaceSessionsInfo, WorkspaceSessionsService,
} from '../common/workspace-sessions';
import { STAGE_STALE_MS } from '../common/run-stage';

interface RunJson {
    spec?: string;
    design?: string;
    created?: string;
    stages?: Array<{ name: string; status?: string }>;
}

interface Provenance {
    provenance?: { spec?: string; run?: string; source?: string };
}

/** stage.json / run.json 的 status → 链路里的状态 */
function statusOf(s: string | undefined): ChainRun['status'] {
    return s === 'ok' ? 'done' : s === 'failed' ? 'failed' : s === 'skipped' ? 'stopped' : s === 'pending' ? 'pending' : 'running';
}

const readJson = async <T>(file: string): Promise<T | undefined> => {
    try {
        return JSON.parse(await fs.promises.readFile(file, 'utf8')) as T;
    } catch {
        return undefined;
    }
};

/** 会话索引的读改写排队：几个环节几乎同时记录时不互相覆盖（后端进程内所有实例共用） */
let indexQueue: Promise<unknown> = Promise.resolve();

function queued<T>(task: () => Promise<T>): Promise<T> {
    const next = indexQueue.then(task, task);
    indexQueue = next.catch(() => undefined);
    return next;
}

/** 运行目录里各环节的 stage.json */
async function stageRunOf(runsDir: string, id: string): Promise<ChainStageRun | undefined> {
    const dirs = await fs.promises.readdir(path.join(runsDir, id), { withFileTypes: true }).catch(() => undefined);
    if (!dirs) {
        return undefined;
    }
    const found: Array<ChainStageRun['stages'][number] & { started: string }> = [];
    for (const d of dirs.filter(e => e.isDirectory())) {
        const st = await readJson<{ status?: string; started?: string; updated?: string; metrics?: { points?: number; feasible?: number } }>(path.join(runsDir, id, d.name, 'stage.json'));
        if (st) {
            // 心跳过期的 running 按失败算，与 Simulation 视图一致
            const stale = st.status === 'running' && st.updated !== undefined && Date.now() - Date.parse(st.updated) > STAGE_STALE_MS;
            found.push({ name: d.name, status: stale ? 'failed' : statusOf(st.status), points: st.metrics?.points, feasible: st.metrics?.feasible, started: st.started ?? '' });
        }
    }
    found.sort((a, b) => a.started.localeCompare(b.started) || a.name.localeCompare(b.name));
    return { id, dir: `out/runs/${id}`, created: found[0]?.started || undefined, stages: found.map(({ started, ...s }) => s) };
}

/**
 * 工作区的 .ide/：会话索引（进 git）和本地状态（不进 git）。
 * 第一次写的时候建目录，并放一个 .gitignore 把 state.local.json 排除掉。
 */
@injectable()
export class WorkspaceSessionsServiceImpl implements WorkspaceSessionsService {

    async read(root: string): Promise<WorkspaceSessionsInfo> {
        const index = await readJson<SessionsIndex>(path.join(root, SESSIONS_INDEX));
        const state = await readJson<LocalState>(path.join(root, LOCAL_STATE));
        //：flow.py 能按路径跑规格（--spec）时，每个会话写自己的规格文件
        const flow = await fs.promises.readFile(path.join(root, 'scripts', 'flow.py'), 'utf8').catch(() => '');
        return {
            index: index && index.sessions && typeof index.sessions === 'object' ? index : { schema: 1, sessions: {} },
            state: state ?? {},
            dseSpecOption: /["']--spec["']/.test(flow),
        };
    }

    recordSpec(root: string, session: string, requirements: string | undefined, spec: string): Promise<void> {
        return queued(async () => {
            const { index } = await this.read(root);
            const rec = index.sessions[session] ?? { specs: [] };
            rec.requirements = requirements ?? rec.requirements;
            rec.specs = [...rec.specs.filter(s => s.file !== spec), { file: spec, at: new Date().toISOString() }];
            index.sessions[session] = rec;
            await this.write(root, SESSIONS_INDEX, index);
        });
    }

    recordRun(root: string, session: string, run: string): Promise<void> {
        return queued(async () => {
            const { index } = await this.read(root);
            const rec = index.sessions[session] ?? { specs: [] };
            if (rec.runs?.includes(run)) {
                return;
            }
            rec.runs = [...rec.runs ?? [], run];
            index.sessions[session] = rec;
            await this.write(root, SESSIONS_INDEX, index);
        });
    }

    async setActive(root: string, session: string | undefined): Promise<void> {
        const { state } = await this.read(root);
        if (state.activeSession === session) {
            return;
        }
        await this.write(root, LOCAL_STATE, { ...state, activeSession: session });
    }

    async chain(root: string, session: string): Promise<SessionChain> {
        const { index } = await this.read(root);
        const rec = index.sessions[session];
        const specs = new Set(rec?.specs.map(s => s.file) ?? []);
        const out: SessionChain = {
            session, requirements: rec?.requirements,
            specs: (rec?.specs ?? []).map(s => ({ ...s, exists: fs.existsSync(path.join(root, s.file)) })),
            dseRuns: [], designs: [], simRuns: [], stageRuns: [],
        };
        const recorded = new Set(rec?.runs ?? []);
        if (!specs.size && !recorded.size) {
            return out;
        }
        const runsDir = runPath(root);
        const ids = (await fs.promises.readdir(runsDir, { withFileTypes: true }).catch(() => [] as fs.Dirent[])).filter(e => e.isDirectory()).map(e => e.name);
        const runs = new Map<string, RunJson>();
        for (const id of ids) {
            const r = await readJson<RunJson>(path.join(runsDir, id, 'run.json'));
            if (r) {
                runs.set(id, r);
            }
        }
        // 运行用的规格：run.json 的 spec（ 起记原路径）；更早的 dse 运行看 dse 环节的 params.spec
        const specOfRun = async (id: string): Promise<string | undefined> => {
            const r = runs.get(id);
            if (r?.spec) {
                return r.spec;
            }
            const st = await readJson<{ params?: { spec?: string } }>(path.join(runsDir, id, 'dse', 'stage.json'));
            return st?.params?.spec && !st.params.spec.startsWith('out/runs/') ? st.params.spec : undefined;
        };
        // 设计点属于哪份规格：provenance.spec；DSE 选出的点记的是拷进运行目录的规格，按 provenance.run 追到那次运行的原规格
        const designSpec = new Map<string, string | undefined>();
        const specOfDesign = async (rel: string): Promise<string | undefined> => {
            if (!designSpec.has(rel)) {
                const d = await readJson<Provenance>(path.join(root, rel));
                let spec = d?.provenance?.spec;
                if (spec?.startsWith('out/runs/') && d?.provenance?.run) {
                    spec = await specOfRun(path.basename(d.provenance.run));
                }
                designSpec.set(rel, spec);
            }
            return designSpec.get(rel);
        };
        for (const id of ids) {
            const r = runs.get(id);
            if (!r) {
                continue;
            }
            const rel = `out/runs/${id}`;
            const stageNames = (r.stages ?? []).map(s => s.name);
            if (fs.existsSync(path.join(runsDir, id, 'dse'))) {
                const spec = await specOfRun(id);
                if (spec && specs.has(spec)) {
                    const st = await readJson<{ status?: string; metrics?: { points?: number; feasible?: number } }>(path.join(runsDir, id, 'dse', 'stage.json'));
                    const selected = fs.existsSync(path.join(runsDir, id, 'dse', 'selected.json')) ? `${rel}/dse/selected.json` : undefined;
                    out.dseRuns.push({ id, dir: rel, status: st?.status === 'skipped' ? 'done' : statusOf(st?.status), created: r.created, spec, points: st?.metrics?.points, feasible: st?.metrics?.feasible, selected });
                }
            }
            if (stageNames.includes('sim') || stageNames.includes('rtl')) {
                const spec = r.spec ?? (r.design ? await specOfDesign(r.design) : undefined);
                if (spec && specs.has(spec)) {
                    // 与 sim-run-service 的运行级汇总一致：skipped 不参与，全部 skipped 时没有环节跑过 → pending
                    const statuses = (r.stages ?? []).filter(s => s.name === 'sim' || s.name === 'rtl').map(s => statusOf(s.status)).filter(s => s !== 'stopped');
                    const status = !statuses.length ? 'pending' : statuses.includes('failed') ? 'failed' : statuses.includes('running') ? 'running' : statuses.includes('pending') ? 'pending' : 'done';
                    out.simRuns.push({ id, dir: rel, status, created: r.created, spec, design: r.design, stages: stageNames.filter(n => n === 'sim' || n === 'rtl') });
                }
            }
        }
        // 设计点：arch/<arch>/designs/**，以及 DSE 运行选定的点
        const archDir = path.join(root, 'arch');
        for (const arch of await fs.promises.readdir(archDir).catch(() => [] as string[])) {
            const designsDir = path.join(archDir, arch, 'designs');
            for (const variant of await fs.promises.readdir(designsDir).catch(() => [] as string[])) {
                for (const f of (await fs.promises.readdir(path.join(designsDir, variant)).catch(() => [] as string[])).filter(n => n.endsWith('.json'))) {
                    const rel = `arch/${arch}/designs/${variant}/${f}`;
                    const spec = await specOfDesign(rel);
                    if (spec && specs.has(spec)) {
                        const d = await readJson<Provenance>(path.join(root, rel));
                        out.designs.push({ file: rel, name: f.replace(/\.json$/, ''), source: d?.provenance?.source, run: d?.provenance?.run });
                    }
                }
            }
        }
        for (const r of out.dseRuns.filter(x => x.selected)) {
            out.designs.push({ file: r.selected!, name: `${r.id} · selected`, source: 'dse', run: r.dir });
        }
        const newest = (a: ChainRun, b: ChainRun) => (b.created ?? b.id).localeCompare(a.created ?? a.id);
        const bySpec = new Set([...out.dseRuns, ...out.simRuns].map(r => r.id));
        for (const id of ids.filter(x => recorded.has(x) && !bySpec.has(x))) {
            const run = await stageRunOf(runsDir, id);
            if (run?.stages.length) {
                out.stageRuns.push(run);
            }
        }
        out.stageRuns.sort((a, b) => (b.created ?? b.id).localeCompare(a.created ?? a.id));
        out.dseRuns.sort(newest);
        out.simRuns.sort(newest);
        return out;
    }

    protected async write(root: string, rel: string, data: unknown): Promise<void> {
        const dir = path.join(root, IDE_DIR);
        await fs.promises.mkdir(dir, { recursive: true });
        const ignore = path.join(dir, '.gitignore');
        if (!fs.existsSync(ignore)) {
            await fs.promises.writeFile(ignore, '# LightningPhi IDE: personal state, not part of the project\nstate.local.json\n');
        }
        await fs.promises.writeFile(path.join(root, rel), JSON.stringify(data, undefined, 2) + '\n');
    }
}
