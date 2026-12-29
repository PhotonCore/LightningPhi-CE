import * as fs from 'fs';
import * as path from 'path';
import { readStageFile } from './flow-process';
import { RUN_ID_RE as RUN_ID } from '../common/flow-stages';
import { PicSpecEntry } from '../common/pds-protocol';
import { TOPOLOGIES_REL, TopologyTable, normalizeSpec, topologyTableProblem } from '../common/pic-spec';

const SPEC_NAME = /^[\w.-]+$/;

export interface PicSpecFile {
    /** 绝对路径 */
    file: string;
    /** 相对工作区根 */
    rel: string;
    /** 来自 out/runs/<id>/ 下 dse / pic 环节时的运行 id */
    runId?: string;
}

async function specNames(dir: string, name?: string): Promise<string[]> {
    if (name !== undefined) {
        return SPEC_NAME.test(name) ? [`${name}.pic.json`] : [];
    }
    return (await fs.promises.readdir(dir).catch(() => [] as string[])).filter(n => n.endsWith('.pic.json')).sort();
}

const isFile = (file: string) => fs.promises.stat(file).then(s => s.isFile(), () => false);

/** 运行目录里哪些环节会输出 PIC spec，以及各自存放 *.pic.json 的子目录（相对环节目录；'' 就是环节目录本身） */
export const SPEC_STAGES: ReadonlyArray<{ stage: string; subdir: string }> = [
    { stage: 'dse', subdir: 'pic' },
    { stage: 'pic', subdir: '' },
];

/**
 * 运行目录里一个环节输出的 spec：该环节 stage.json 的 artifacts 里 kind = pic_spec 的条目（path 相对环节目录，
 * dse 环节在 dse/pic/<变体>-<workload>-opu<N>.pic.json，pic 环节直接在 pic/<name>.pic.json），
 * 再并上 subdir 下的 *.pic.json（stage.json 缺失 / 没登记时也能读）。
 */
export async function stageSpecFiles(root: string, runId: string, { stage: stageName, subdir }: typeof SPEC_STAGES[number], name?: string): Promise<PicSpecFile[]> {
    const stageDir = path.join(root, 'out', 'runs', runId, stageName);
    const stage = await readStageFile(path.join(stageDir, 'stage.json'));
    if (stage?.incomplete === true) {
        return [];
    }
    const files = new Set<string>();
    for (const a of Array.isArray(stage?.artifacts) ? stage.artifacts as unknown[] : []) {
        const p = a && typeof a === 'object' ? a as { kind?: unknown; path?: unknown } : {};
        if (p.kind !== 'pic_spec' || typeof p.path !== 'string' || !p.path.endsWith('.pic.json')) {
            continue;
        }
        const file = path.resolve(stageDir, p.path);
        const rel = path.relative(stageDir, file);
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && (name === undefined || path.basename(file) === `${name}.pic.json`)) {
            files.add(file);
        }
    }
    const dir = path.join(stageDir, subdir);
    for (const n of await specNames(dir, name)) {
        files.add(path.join(dir, n));
    }
    const out: PicSpecFile[] = [];
    for (const file of [...files].sort()) {
        if (await isFile(file)) {
            out.push({ file, rel: path.relative(root, file), runId });
        }
    }
    return out;
}

async function runSpecFiles(root: string, runId: string, name?: string): Promise<PicSpecFile[]> {
    return (await Promise.all(SPEC_STAGES.map(s => stageSpecFiles(root, runId, s, name)))).flat();
}

/**
 * 工作区里的 PIC spec 文件：pic/spec/<name>.pic.json（进 git 的那份），给了 runId 再加上
 * out/runs/<runId>/ 里 dse 环节和 pic 环节的输出（见 stageSpecFiles）。name 给了就只取这一个名字，不存在的不返回。
 */
export async function picSpecFiles(root: string, opts: { runId?: string; name?: string } = {}): Promise<PicSpecFile[]> {
    const dir = path.join(root, 'pic', 'spec');
    const out: PicSpecFile[] = [];
    for (const n of await specNames(dir, opts.name)) {
        const file = path.join(dir, n);
        if (await isFile(file)) {
            out.push({ file, rel: path.relative(root, file) });
        }
    }
    if (opts.runId !== undefined && RUN_ID.test(opts.runId)) {
        out.push(...await runSpecFiles(root, opts.runId, opts.name));
    }
    return out;
}

/**
 * 这次运行的 dse 环节没出 spec 的原因（opu=0 等）：stage.json 的 metrics.pic_spec 是 null 时取 metrics.pic_spec_reason；
 * 运行里找得到 spec、或环节没记 pic_spec（更早的运行、还在跑）都返回 undefined，不当错误。
 */
export async function runSpecSkipReason(root: string, runId: string): Promise<string | undefined> {
    if (!RUN_ID.test(runId)) {
        return undefined;
    }
    const stage = await readStageFile(path.join(root, 'out', 'runs', runId, 'dse', 'stage.json'));
    const m = stage?.metrics;
    if (!m || m.pic_spec !== null || (await runSpecFiles(root, runId)).length) {
        return undefined;
    }
    return typeof m.pic_spec_reason === 'string' && m.pic_spec_reason ? m.pic_spec_reason : 'no PIC spec was written (the run recorded no reason)';
}

/** 工作区（DSE 仓库）里导出的拓扑展开规则；没有 / 读不了 / 自测不过都给原因 */
export async function readTopologies(root: string): Promise<{ table?: TopologyTable; problem?: string }> {
    const file = path.join(root, TOPOLOGIES_REL);
    let text: string;
    try {
        text = await fs.promises.readFile(file, 'utf8');
    } catch {
        return { problem: `${TOPOLOGIES_REL} not found in the workspace (needed to expand the topology shorthand of schema 2 specs)` };
    }
    let table: unknown;
    try {
        table = JSON.parse(text);
    } catch (e) {
        return { problem: `${TOPOLOGIES_REL}: ${e instanceof Error ? e.message : e}` };
    }
    const problem = topologyTableProblem(table);
    return problem ? { problem } : { table: table as TopologyTable };
}

/** 读一份 spec（schema 1 / 2）→ 条目：能读出的带规范视图、器件数、光路，读不出的带原因 */
export async function readSpecEntry(f: PicSpecFile, topologies: () => Promise<{ table?: TopologyTable; problem?: string }>): Promise<PicSpecEntry> {
    const base: PicSpecEntry = { file: f.file, rel: f.rel, ...(f.runId ? { runId: f.runId } : {}) };
    try {
        const raw = JSON.parse(await fs.promises.readFile(f.file, 'utf8'));
        const needsTable = raw?.schema === 2 && raw?.top && typeof raw.top === 'object' && ('topology' in raw.top || 'instances' in raw.top);
        const t = needsTable ? await topologies() : undefined;
        const view = normalizeSpec(raw, t?.table, t?.problem);
        return { ...base, spec: view.spec, counts: view.counts, circuit: view.circuit, ...(view.composites ? { composites: view.composites } : {}), warnings: view.warnings.length ? view.warnings : undefined };
    } catch (e) {
        return { ...base, error: e instanceof Error ? e.message : String(e) };
    }
}
