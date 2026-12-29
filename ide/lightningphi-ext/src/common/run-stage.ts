/**
 * 运行目录里环节的状态：out/runs/<run>/<stage>/stage.json（契约见 mlir-accel-dse-v2 docs/mlir/03-layout.md §9.2 / §11.4）。
 * 纯函数，不依赖 Theia：前端读取器（Simulation 视图）与后端（SimRunServiceImpl / DseRunServiceImpl）共用这一份解析。
 * 环节 id 就是运行目录下的子目录名，读取方不预设集合。读取方不改写 stage.json，过期 / 超时只改变返回给界面的状态。
 */
import { ProcessBasis, parseConsumedStages, parseProcessBasis } from './process-stale';

/** 界面四态：planned 没开始，probing 在跑 / 在等，ready 完成，failed 失败 */
export type StageState = 'planned' | 'probing' | 'ready' | 'failed';

/** status=running 且 updated 距今超过这个时间（5 个 60 s 心跳）即视为过期；pending 不适用 */
export const STAGE_STALE_MS = 300_000;

export type StepStatus = 'pending' | 'running' | 'ok' | 'failed' | 'skipped';
export type StageStatus = StepStatus;
const STATUSES: StageStatus[] = ['pending', 'running', 'ok', 'failed', 'skipped'];

/** 认识的 status 返回它自己，其余（缺失、拼错）返回 undefined */
export function stepStatusOf(s: unknown): StepStatus | undefined {
    return STATUSES.find(x => x === s);
}

export interface StageStep {
    id: string;
    status: StepStatus;
}

/** stage.json 的 artifacts 里的一项：path 相对环节目录 */
export interface StageArtifact {
    path: string;
    kind?: string;
}

export type QuotaKind = 'job' | 'session' | 'user';

/** 配额监视终止环节时写进 stage.json 的结构化超限信息（dse docs/deployment/container-images.md §6.4）；top 最多 3 项、按 bytes 降序 */
export interface StageQuota {
    kind: QuotaKind;
    limit_gb: number;
    used_bytes: number;
    top: { path: string; bytes: number }[];
}

const QUOTA_KINDS: QuotaKind[] = ['job', 'session', 'user'];

/** 严格解析 stage.json 的 quota：形状不对（缺项、类型错、负数、未知种类）整个丢掉，界面退回显示 error 原文；top 里不合格的项跳过，最多取 3 项 */
export function parseStageQuota(v: unknown): StageQuota | undefined {
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
        return undefined;
    }
    const o = v as Record<string, unknown>;
    const kind = QUOTA_KINDS.find(k => k === o.kind);
    const num = (x: unknown) => typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : undefined;
    const limit = num(o.limit_gb);
    const used = num(o.used_bytes);
    if (!kind || limit === undefined || used === undefined || !Array.isArray(o.top)) {
        return undefined;
    }
    const top = o.top.flatMap((t): { path: string; bytes: number }[] => {
        const r = (t && typeof t === 'object' ? t : {}) as Record<string, unknown>;
        const bytes = num(r.bytes);
        return typeof r.path === 'string' && r.path && bytes !== undefined ? [{ path: r.path, bytes }] : [];
    }).slice(0, 3);
    return { kind, limit_gb: limit, used_bytes: used, top };
}

/** stage.json 顶层的混合结构标识（dse）：只在 hybrid=true 时出现；notice 是后端写的英文原文 */
export interface StageHybrid {
    theory: string[];
    sources: Record<string, string>;
    notice?: string;
}

/** 读 stage.json 顶层的 hybrid / theory_devices / device_sources / hybrid_notice；hybrid 不是 true 返回 undefined（非混合链路没有这些键） */
export function parseStageHybrid(o: { hybrid?: unknown; theory_devices?: unknown; device_sources?: unknown; hybrid_notice?: unknown }): StageHybrid | undefined {
    if (o.hybrid !== true) {
        return undefined;
    }
    const theory = Array.isArray(o.theory_devices) ? o.theory_devices.filter((d): d is string => typeof d === 'string' && !!d) : [];
    const sources: Record<string, string> = {};
    if (o.device_sources && typeof o.device_sources === 'object' && !Array.isArray(o.device_sources)) {
        for (const [k, v] of Object.entries(o.device_sources)) {
            if (typeof v === 'string') {
                sources[k] = v;
            }
        }
    }
    const h: StageHybrid = { theory, sources };
    if (typeof o.hybrid_notice === 'string' && o.hybrid_notice) {
        h.notice = o.hybrid_notice;
    }
    return h;
}

/** 多个环节的混合标识合并：任一混合则混合，理论器件取并集 */
export function mergeHybrid(list: Array<StageHybrid | undefined>): StageHybrid | undefined {
    const hs = list.filter((h): h is StageHybrid => !!h);
    if (!hs.length) {
        return undefined;
    }
    return { theory: [...new Set(hs.flatMap(h => h.theory))].sort(), sources: Object.assign({}, ...hs.map(h => h.sources)), notice: hs.find(h => h.notice)?.notice };
}

export interface StageFile {
    status: StageStatus;
    /** 混合结构（有源器件用理论模型，不可流片）；非混合没有这个键 */
    hybrid?: StageHybrid;
    started?: string;
    updated?: string;
    error?: string;
    /** 磁盘配额超限被终止（退出码 76，dse docs/deployment/container-images.md §6.4）：status 同时是 failed，已写出的部分产物保留但不是通过的证据 */
    incomplete?: true;
    /** incomplete 且由配额监视终止时的结构化超限信息；旧文件 / 其它 incomplete 原因没有它，界面退回显示 error */
    quota?: StageQuota;
    steps: StageStep[];
    /** 写入方的标量汇总（§9.2 的 metrics）；E/O Co-verification 读它，其余读取方不关心。文件里没有就不出现这个键 */
    metrics?: Record<string, unknown>;
    /** §9.2 的 artifacts（只取带 path 的项）；文件里没有 artifacts 数组就不出现这个键 */
    artifacts?: StageArtifact[];
    /** 环节开始时各芯片的工艺（process_basis）；不依赖工艺的环节 / 旧文件没有 */
    processBasis?: ProcessBasis;
    /** 上次运行的参数（Run again 预填）；文件里没有就不出现 */
    params?: Record<string, unknown>;
    /** inputs_consumed 里引用的上游环节（判下游连带过期用） */
    consumed?: string[];
}

/** stage.json 存在但读不出来（坏 JSON、status 缺失或不认识） */
export interface StageUnreadable {
    unreadable: string;
}

export type StageRead = StageFile | StageUnreadable | undefined;

/** failed 的原因：stale = 心跳过期，missing = 等待超时仍没有 stage.json，unreadable = 文件坏了，error = 写入方记的失败原因 */
export type StageReason = 'stale' | 'missing' | 'unreadable' | 'error';

export interface StageView {
    state: StageState;
    reason?: StageReason;
    /** reason 为 unreadable / error 时的原文 */
    message?: string;
    /** 环节被磁盘配额终止（stage.json 标 incomplete）；界面显示“未完成（超出磁盘配额）”而不是普通失败，message 是写入方的 error（配额种类 / 上限 / 用量 / 前三目录） */
    incomplete?: true;
    /** 结构化的配额超限信息（仅 incomplete 且 stage.json 带合格的 quota 时有） */
    quota?: StageQuota;
    /** 混合结构标识（来自 stage.json 顶层）；汇总视图取各环节的并集 */
    hybrid?: StageHybrid;
    /** 分步进度：done = ok + skipped，total = 步骤总数；没有 steps 时省略 */
    progress?: { done: number; total: number };
}

/** stage.json 顶层对象的原始字段（未校验类型；§9.2 的字段加 §11.4 的 updated / steps） */
export interface StageRaw {
    status?: string;
    started?: string;
    updated?: string;
    finished?: string | null;
    elapsed_s?: number;
    params?: Record<string, unknown>;
    metrics?: Record<string, unknown>;
    artifacts?: unknown;
    log?: string;
    error?: string | null;
    incomplete?: unknown;
    quota?: unknown;
    steps?: unknown;
    hybrid?: unknown;
    hybrid_notice?: unknown;
    theory_devices?: unknown;
    device_sources?: unknown;
    process_basis?: unknown;
    inputs_consumed?: unknown;
}

/**
 * 读取方判断一个 stage.json 能不能当证据：status 为 ok 且没标 incomplete（对应后端 runlog.stage_usable，唯一口径）。
 * 配额超限的环节写出的是 failed + incomplete，这里再对 ok + incomplete 的自相矛盾文件也拒收。
 */
export function stageRawUsable(raw: { status?: unknown; incomplete?: unknown } | undefined | null): boolean {
    return !!raw && raw.status === 'ok' && raw.incomplete !== true;
}

export function stageUsable(read: StageRead): read is StageFile {
    return !!read && !('unreadable' in read) && stageRawUsable(read);
}

/** 解析 stage.json 的顶层对象，不检查 status；不是合法 JSON 或顶层不是对象返回 undefined（后端按「没有」处理） */
export function parseStageRaw<T extends StageRaw = StageRaw>(text: string): T | undefined {
    try {
        const raw: unknown = JSON.parse(text);
        return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as T : undefined;
    } catch {
        return undefined;
    }
}

/** 严格解析（前端读取方用）：坏 JSON、顶层不是对象、status 缺失或不认识 → unreadable */
export function parseStageJson(text: string): StageFile | StageUnreadable {
    let raw: unknown;
    try {
        raw = JSON.parse(text);
    } catch (e) {
        return { unreadable: `stage.json is not valid JSON: ${e instanceof Error ? e.message : String(e)}` };
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { unreadable: 'stage.json: top level must be an object' };
    }
    const o = raw as StageRaw;
    const status = stepStatusOf(o.status);
    if (!status) {
        return { unreadable: `stage.json: unknown status ${JSON.stringify(o.status)}` };
    }
    const str = (v: unknown) => typeof v === 'string' && v ? v : undefined;
    const steps = Array.isArray(o.steps)
        ? o.steps.flatMap((s): StageStep[] => {
            const r = (s && typeof s === 'object' ? s : {}) as Record<string, unknown>;
            const st = stepStatusOf(r.status);
            return st ? [{ id: str(r.id) ?? '', status: st }] : [];
        })
        : [];
    const file: StageFile = { status, started: str(o.started), updated: str(o.updated), error: str(o.error), steps };
    if (o.incomplete === true) {
        file.incomplete = true;
        const quota = parseStageQuota(o.quota);
        if (quota) {
            file.quota = quota;
        }
    }
    const hybrid = parseStageHybrid(o);
    if (hybrid) {
        file.hybrid = hybrid;
    }
    if (o.metrics && typeof o.metrics === 'object' && !Array.isArray(o.metrics)) {
        file.metrics = o.metrics;
    }
    if (Array.isArray(o.artifacts)) {
        file.artifacts = o.artifacts.flatMap((a): StageArtifact[] => {
            const r = (a && typeof a === 'object' ? a : {}) as Record<string, unknown>;
            const path = str(r.path);
            return path ? [{ path, kind: str(r.kind) }] : [];
        });
    }
    if (o.params && typeof o.params === 'object' && !Array.isArray(o.params)) {
        file.params = o.params;
    }
    const basis = parseProcessBasis(o.process_basis);
    if (basis) {
        file.processBasis = basis;
    }
    const consumed = parseConsumedStages(o.inputs_consumed);
    if (consumed) {
        file.consumed = consumed;
    }
    return file;
}

/** 契约规定时间是 UTC；写入方偶尔漏掉时区标记时按 UTC 解析，而不是按浏览器本地时区 */
export function parseUtc(s: string | undefined): number | undefined {
    if (!s) {
        return undefined;
    }
    const t = Date.parse(/T\d\d:\d\d(:\d\d(\.\d+)?)?$/.test(s) ? `${s}Z` : s);
    return Number.isNaN(t) ? undefined : t;
}

export function stepProgress(steps: StageStep[]): { done: number; total: number } | undefined {
    return steps.length ? { done: steps.filter(s => s.status === 'ok' || s.status === 'skipped').length, total: steps.length } : undefined;
}

export interface StageWait {
    /** 开始等待的时间（ms）；IDE 自己启动了环节、而 stage.json 还没出现时才有 */
    since: number;
    timeoutMs: number;
}

/**
 * §11.4 第 2 点的映射表加第 4 点的读取方判据。
 * 无 stage.json：未在等待 → planned；等待超时 → failed（missing）；还没超时 → probing
 */
export function stageView(read: StageRead, now: number, wait?: StageWait): StageView {
    const v = stageViewBase(read, now, wait);
    return read && !('unreadable' in read) && read.hybrid ? { ...v, hybrid: read.hybrid } : v;
}

function stageViewBase(read: StageRead, now: number, wait?: StageWait): StageView {
    if (!read) {
        if (!wait) {
            return { state: 'planned' };
        }
        return now - wait.since > wait.timeoutMs ? { state: 'failed', reason: 'missing' } : { state: 'probing' };
    }
    if ('unreadable' in read) {
        return { state: 'failed', reason: 'unreadable', message: read.unreadable };
    }
    const progress = stepProgress(read.steps);
    if (read.incomplete && (read.status === 'failed' || read.status === 'ok')) {
        return { state: 'failed', reason: 'error', message: read.error, incomplete: true, ...(read.quota ? { quota: read.quota } : {}), progress };
    }
    switch (read.status) {
        case 'ok': return { state: 'ready', progress };
        case 'failed': return { state: 'failed', reason: 'error', message: read.error, progress };
        case 'skipped': return { state: 'planned', progress };
        case 'pending': return { state: 'probing', progress };
        case 'running': {
            const heartbeat = parseUtc(read.updated) ?? parseUtc(read.started);
            return heartbeat !== undefined && now - heartbeat > STAGE_STALE_MS
                ? { state: 'failed', reason: 'stale', progress }
                : { state: 'probing', progress };
        }
    }
}

/**
 * 一次运行的汇总（环节逐个判定后取最差）：任一 failed → failed（原因取第一个失败的环节）；否则任一 probing → probing；
 * 否则至少一个环节 ready → ready；否则 planned。skipped（→ planned）不拖后腿。进度 = 各环节 done / total 相加
 */
export function runView(stages: StageView[]): StageView {
    const progresses = stages.map(v => v.progress).filter((p): p is { done: number; total: number } => !!p);
    const progress = progresses.length ? { done: progresses.reduce((a, p) => a + p.done, 0), total: progresses.reduce((a, p) => a + p.total, 0) } : undefined;
    const failed = stages.find(v => v.state === 'failed');
    const hybrid = mergeHybrid(stages.map(v => v.hybrid));
    const mark = hybrid ? { hybrid } : {};
    if (failed) {
        return { ...failed, progress, ...mark };
    }
    const state: StageState = stages.some(v => v.state === 'probing') ? 'probing' : stages.some(v => v.state === 'ready') ? 'ready' : 'planned';
    return { state, progress, ...mark };
}

/** 一个运行目录里各环节的 stage.json（环节 id = 子目录名） */
export type RunStages = Record<string, StageRead>;

/** 下一次需要重新判定的时刻（running 环节的过期点）；没有 running 环节返回 undefined */
export function nextStaleAt(stages: RunStages): number | undefined {
    const times = Object.values(stages).flatMap(r => {
        if (!r || 'unreadable' in r || r.status !== 'running') {
            return [];
        }
        const t = parseUtc(r.updated) ?? parseUtc(r.started);
        return t === undefined ? [] : [t + STAGE_STALE_MS + 1];
    });
    return times.length ? Math.min(...times) : undefined;
}
