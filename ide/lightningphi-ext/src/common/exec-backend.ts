/**
 * 执行后端设置（Ref，设计 docs/deployment/container-images.md 第 6 节）。
 * 纯数据 / 纯函数，不依赖 Theia；后端实现见 node/exec-backend.ts。
 *
 * 数据只来自平台命令行 scripts/common/exec_backend.py 的三条命令：
 *   list --json  用户视图（目标 id / 显示名 / 类别 / 限额 / 预检 / 凭据状态；没有主机、用户、凭据引用名、路径）
 *   select <id>  只存目标 id
 *   resolve      当前生效的后端；选了远程而配置缺失 / 目标未知 / 配置或选择文件坏时报错（退出码 2，stderr 一行 JSON）
 * 界面只能在管理员定义的目标里选；后端报错时把后端给的原因原样显示，不改选、不回落本地。
 *
 * 凭据状态（Ref，设计 6.2 / 6.8）：远程目标的凭据引用名由管理员在目标里定义，用户不选、不填、也看不到。
 * 界面只显示状态：取自用户视图 `list --json` 每个远程目标的 `credential.state`（枚举，平台侧与 credentials.py check 同一判定）；
 * 管理员视图（show）、credentials.py、凭据本体与引用名都不经过 IDE。
 */
export const EXEC_BACKEND_SERVICE_PATH = '/services/lightningflow/exec-backend';
export const ExecBackendService = Symbol('ExecBackendService');

/** list --json 的 schema 版本；不认识的版本按错误处理，不猜字段 */
export const EXEC_BACKEND_SCHEMA = 1;
/** 与 exec_backend.py 的 _ID_RE 相同：目标 id 的合法形状（也保证不会被当成命令行选项） */
export const BACKEND_ID_RE = /^[a-z0-9][a-z0-9_.-]{0,62}$/;
export const BACKEND_LOCAL = 'local';

export type BackendKind = 'local' | 'remote';
export type LimitValue = string | number;

/** 预检状态（exec_backend.py check_status）：local 是 n/a；只有 ok 可选 */
export const CHECK_STATES = ['n/a', 'ok', 'failed', 'unchecked', 'stale'] as const;
export type BackendCheck = typeof CHECK_STATES[number];

/**
 * 远程目标的凭据在平台凭据库里的状态（用户视图 credential.state，值域 = accel-dse credentials.STATES）：
 * ok = 在库里且权限正确；missing（no-credential）= 库里没有；insecure = 权限 / 属主不对；no-store = 没有凭据库；in-workspace（store-in-workspace）= 库在工作区内；
 * bad-ref = 管理员配的引用名形状不对；unknown = 平台判不了 / 没见过的值。
 */
export const CREDENTIAL_STATES = ['ok', 'missing', 'insecure', 'no-store', 'in-workspace', 'bad-ref', 'unknown'] as const;
export type CredentialState = typeof CREDENTIAL_STATES[number];

/** 远程目标的凭据：只有状态，没有引用名、凭据本体、路径或命令行的原文 */
export interface CredentialView {
    state: CredentialState;
}

/**
 * 用户视图里的一个目标：id / 显示名 / 类别 / 限额，加上预检结论。
 * check / selectable 是平台命令行带 T6以后才有；旧命令行不带，两项都没有，界面按可选处理。
 */
export interface BackendView {
    id: string;
    displayName: string;
    kind: BackendKind;
    limits: Record<string, LimitValue>;
    check?: BackendCheck;
    selectable?: boolean;
    /** 远程目标的凭据状态；本地没有；旧命令行（用户视图不带 credential）也没有这项 */
    credential?: CredentialView;
}

export interface BackendProblem {
    /** 后端给的错误码（unknown-target / no-config / bad-selection / invalid-config …）；本模块自己产生的：no-cli / no-python / bad-output / bad-id / timeout / failed */
    code: string;
    /** 后端给的原因，原样 */
    message: string;
}

export interface ExecBackendState {
    /** 选择里存的目标 id（可能不在 backends 里：配置被改过）；list 失败时没有 */
    selected?: string;
    /** 管理员定义的目标（local 永远在最前面）；list 失败时为空 */
    backends: BackendView[];
    /** 当前实际生效的后端（resolve 成功）；有 problem 时没有，界面不得把任何一项标成生效 */
    effective?: BackendView;
    /** 后端拒绝时的原因 */
    problem?: BackendProblem;
    /** 这个模式下设置不由 IDE 管（沙箱：平台管理员管，S 里没有平台脚本）；原因文字 */
    unmanaged?: string;
    /** 本地磁盘用量与上限（只读）；list 失败 / 沙箱时没有这项 */
    diskQuota?: DiskQuotaState;
    /** 明确仅远程的环节清单（只读）；list 失败 / 沙箱时没有这项 */
    remoteOnly?: RemoteOnlyState;
}

export interface ExecBackendSelectResult {
    /** 选择之后重新读到的状态 */
    state: ExecBackendState;
    /** 选择被拒绝：原因；这时状态里的选择没有变 */
    rejected?: BackendProblem;
}

export interface ExecBackendService {
    getState(root: string): Promise<ExecBackendState>;
    /** 只收目标 id；界面没有任何输入主机 / 路径 / 凭据的入口 */
    select(root: string, id: string): Promise<ExecBackendSelectResult>;
}

export class BackendOutputError extends Error { }

function isRecord(x: unknown): x is Record<string, unknown> {
    return typeof x === 'object' && x !== null && !Array.isArray(x);
}

/**
 * 一个目标的用户视图。只复制白名单字段：就算平台命令行以后（或被替换成的程序）多吐了 host / credential_ref 之类，也不会带进界面
 * （credential 只取其 state，对象里别的键丢弃）。limits 只留已知限额键（LIMIT_LABELS）的标量，其余丢弃；形状不对抛 BackendOutputError。
 */
export function parseBackendView(raw: unknown): BackendView {
    if (!isRecord(raw)) {
        throw new BackendOutputError('backend entry is not an object');
    }
    const { id, display_name: displayName, kind, limits } = raw;
    if (typeof id !== 'string' || !BACKEND_ID_RE.test(id)) {
        throw new BackendOutputError(`backend entry has a bad id: ${JSON.stringify(id)}`);
    }
    if (typeof displayName !== 'string') {
        throw new BackendOutputError(`backend ${id} has no display_name`);
    }
    if (kind !== 'local' && kind !== 'remote') {
        throw new BackendOutputError(`backend ${id} has a bad kind: ${JSON.stringify(kind)}`);
    }
    if ((kind === 'local') !== (id === BACKEND_LOCAL)) {
        throw new BackendOutputError(`backend ${id}: kind ${kind} does not match its id`);
    }
    if (!isRecord(limits)) {
        throw new BackendOutputError(`backend ${id} has no limits`);
    }
    const out: Record<string, LimitValue> = {};
    for (const [k, v] of Object.entries(limits)) {
        if (LIMIT_LABELS.some(l => l.key === k) && (typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)))) {
            out[k] = v;
        }
    }
    const view: BackendView = { id, displayName, kind, limits: out };
    const { check, selectable } = raw;
    if (check !== undefined || selectable !== undefined) {
        if (!CHECK_STATES.includes(check as BackendCheck) || typeof selectable !== 'boolean') {
            throw new BackendOutputError(`backend ${id} has a bad check / selectable: ${JSON.stringify(check)} / ${JSON.stringify(selectable)}`);
        }
        if (selectable !== (check === 'ok' || check === 'n/a') || (kind === 'local') !== (check === 'n/a')) {
            throw new BackendOutputError(`backend ${id}: check ${JSON.stringify(check)} does not match selectable ${selectable} / kind ${kind}`);
        }
        view.check = check as BackendCheck;
        view.selectable = selectable;
    }
    if (kind === 'remote' && 'credential' in raw) {
        const cred = raw.credential;
        if (!isRecord(cred) || typeof cred.state !== 'string') {
            throw new BackendOutputError(`backend ${id} has a bad credential: ${JSON.stringify(cred)}`);
        }
        view.credential = { state: credentialStateFromValue(cred.state) };
    }
    return view;
}

/** 预检没通过的目标（命令行明确说不可选；旧命令行不带这项，按可选处理） */
export function isUnselectable(b: BackendView): boolean {
    return b.selectable === false;
}

/** 不可选目标下一步要在命令行里做什么（管理员 / 部署侧的命令，界面不执行）；可选的目标没有 */
export function unselectableHint(b: BackendView): string | undefined {
    if (!isUnselectable(b)) {
        return undefined;
    }
    return b.check === 'unchecked'
        ? `epda-remote deploy ${b.id}, then epda-remote check ${b.id}`
        : `epda-remote check ${b.id} (if it keeps failing: epda-remote deploy ${b.id})`;
}

/** `exec_backend.py list --json` 的输出 */
export function parseBackendList(text: string): { selected: string; backends: BackendView[] } {
    let doc: unknown;
    try {
        doc = JSON.parse(text);
    } catch {
        throw new BackendOutputError('list --json did not print JSON');
    }
    if (!isRecord(doc) || doc.schema !== EXEC_BACKEND_SCHEMA) {
        throw new BackendOutputError(`list --json: unsupported schema ${isRecord(doc) ? JSON.stringify(doc.schema) : '(not an object)'}, expected ${EXEC_BACKEND_SCHEMA}`);
    }
    if (typeof doc.selected !== 'string' || !Array.isArray(doc.backends)) {
        throw new BackendOutputError('list --json: missing selected / backends');
    }
    const backends = doc.backends.map(parseBackendView);
    const ids = new Set(backends.map(b => b.id));
    if (ids.size !== backends.length || backends[0]?.id !== BACKEND_LOCAL) {
        throw new BackendOutputError('list --json: duplicate ids, or local is not the first entry');
    }
    return { selected: doc.selected, backends };
}

/** `exec_backend.py resolve` 的输出（一个目标的用户视图） */
export function parseResolved(text: string): BackendView {
    try {
        return parseBackendView(JSON.parse(text));
    } catch (e) {
        throw e instanceof BackendOutputError ? e : new BackendOutputError('resolve did not print JSON');
    }
}

/** credential.state 的取值（accel-dse credentials.STATES）→ 界面状态；没见过的值一律 unknown，不把原文带出来 */
export function credentialStateFromValue(value: string | undefined): CredentialState {
    switch (value) {
        case 'ok': return 'ok';
        case 'no-credential': return 'missing';
        case 'insecure': return 'insecure';
        case 'no-store': return 'no-store';
        case 'store-in-workspace': return 'in-workspace';
        case 'bad-ref': return 'bad-ref';
        default: return 'unknown';
    }
}

/** 命令行失败时 stderr 里的原因：最后一行 `{"ok": false, "code", "error"}`；不是这个形状就原样截一段 */
export function parseProblem(stderr: string, exitCode: number | null | undefined): BackendProblem {
    const lines = stderr.split('\n').map(l => l.trim()).filter(Boolean);
    for (const line of lines.reverse()) {
        try {
            const d: unknown = JSON.parse(line);
            if (isRecord(d) && d.ok === false && typeof d.error === 'string') {
                return { code: typeof d.code === 'string' ? d.code : 'failed', message: d.error };
            }
        } catch {
            // 不是 JSON 行，继续往前找
        }
    }
    const text = stderr.trim().slice(-500);
    return { code: 'failed', message: text || `exec_backend.py exited with code ${exitCode ?? 'unknown'}` };
}

/** 限额项的显示顺序与名字；也是用户视图里允许出现的限额键（平台命令行校验配置时也拒绝其它键） */
export const LIMIT_LABELS: ReadonlyArray<{ key: string; label: string; unit?: string }> = [
    { key: 'cpus', label: 'CPUs' },
    { key: 'mem', label: 'Memory' },
    { key: 'time', label: 'Time limit' },
    { key: 'max_time', label: 'Time limit' },
    { key: 'max_concurrent', label: 'Max concurrent jobs' },
    { key: 'min_free_gb', label: 'Min free disk', unit: 'GB' },
];

export function orderedLimits(limits: Record<string, LimitValue>): Array<{ key: string; label: string; value: string }> {
    return LIMIT_LABELS.filter(l => l.key in limits).map(l => ({ key: l.key, label: l.label, value: `${limits[l.key]}${l.unit ? ` ${l.unit}` : ''}` }));
}

/** `exec_backend.py quota --json` 的 schema 版本；不认识的版本按错误处理 */
export const QUOTA_SCHEMA = 1;
/** 与 accel-dse diskspace.py 的 _ID_RE 相同：配额归属的用户 / 会话名形状 */
export const QUOTA_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** 与 accel-dse diskspace.GB 相同：1 GB = 1e9 字节 */
export const GB = 1e9;
/** 本地后端没有磁盘配额命令（平台版本还不带 `quota`）时的错误码；本模块自己产生 */
export const QUOTA_UNAVAILABLE = 'quota-unavailable';

/**
 * 本地后端磁盘配额与当前用量（§6.4）：计量单位是 (用户, 会话)；单作业上限只有上限没有「当前用量」（作业结束后目录仍计入会话）。
 * 用户总量只在管理员设了 user_disk_quota_gb 时才有。全部只读：界面没有改配额的入口，配额只由管理员在执行后端配置的 local 段里设。
 */
export interface DiskQuotaView {
    user: string;
    session: string;
    limits: { sessionGb: number; jobGb: number; userGb?: number; pollS?: number };
    usage: { sessionBytes: number; userBytes?: number };
}

export interface DiskQuotaState {
    view?: DiskQuotaView;
    /** 读不到时的原因：no-disk-quota / bad-disk-quota 是后端的原话（本地后端拒绝起跑），quota-unavailable 是平台命令行没有 quota 命令 */
    problem?: BackendProblem;
}

function positive(x: unknown): x is number {
    return typeof x === 'number' && Number.isFinite(x) && x > 0;
}

function nonNegative(x: unknown): x is number {
    return typeof x === 'number' && Number.isFinite(x) && x >= 0;
}

/** `exec_backend.py quota --json` 的输出；只复制白名单字段，形状不对抛 BackendOutputError */
export function parseDiskQuota(text: string): DiskQuotaView {
    let doc: unknown;
    try {
        doc = JSON.parse(text);
    } catch {
        throw new BackendOutputError('quota --json did not print JSON');
    }
    if (!isRecord(doc) || doc.schema !== QUOTA_SCHEMA) {
        throw new BackendOutputError(`quota --json: unsupported schema ${isRecord(doc) ? JSON.stringify(doc.schema) : '(not an object)'}, expected ${QUOTA_SCHEMA}`);
    }
    const { user, session, limits, usage } = doc;
    if (typeof user !== 'string' || !QUOTA_ID_RE.test(user) || typeof session !== 'string' || !QUOTA_ID_RE.test(session)) {
        throw new BackendOutputError('quota --json: bad user / session');
    }
    if (!isRecord(limits) || !positive(limits.session_gb) || !positive(limits.job_gb)) {
        throw new BackendOutputError('quota --json: session_gb / job_gb must be positive numbers');
    }
    if (limits.job_gb > limits.session_gb) {
        throw new BackendOutputError('quota --json: job_gb is larger than session_gb');
    }
    if ((limits.user_gb ?? null) !== null && !positive(limits.user_gb)) {
        throw new BackendOutputError('quota --json: user_gb must be a positive number or null');
    }
    if ((limits.poll_s ?? null) !== null && !positive(limits.poll_s)) {
        throw new BackendOutputError('quota --json: poll_s must be a positive number or null');
    }
    if (!isRecord(usage) || !nonNegative(usage.session_bytes)) {
        throw new BackendOutputError('quota --json: session_bytes must be a non-negative number');
    }
    const userGb = limits.user_gb ?? undefined;
    const userBytes = usage.user_bytes ?? undefined;
    if ((userBytes !== undefined) !== (userGb !== undefined) || (userBytes !== undefined && !nonNegative(userBytes))) {
        throw new BackendOutputError('quota --json: user_bytes must be present exactly when user_gb is');
    }
    const out: DiskQuotaView = {
        user, session,
        limits: { sessionGb: limits.session_gb, jobGb: limits.job_gb },
        usage: { sessionBytes: usage.session_bytes },
    };
    if (userGb !== undefined) {
        out.limits.userGb = userGb as number;
        out.usage.userBytes = userBytes as number;
    }
    if (limits.poll_s !== undefined && limits.poll_s !== null) {
        out.limits.pollS = limits.poll_s as number;
    }
    return out;
}

export type QuotaLevel = 'ok' | 'warn' | 'over';
/** 到上限的 90% 起提醒；严格大于上限才算超（与 diskspace.breach 同口径：恰好等于上限不算超） */
export const QUOTA_WARN_RATIO = 0.9;

export function quotaLevel(usedBytes: number, limitGb: number): QuotaLevel {
    const limit = limitGb * GB;
    return usedBytes > limit ? 'over' : usedBytes >= limit * QUOTA_WARN_RATIO ? 'warn' : 'ok';
}

/** 0..1，用于画条；超限也封顶 1 */
export function quotaRatio(usedBytes: number, limitGb: number): number {
    return Math.min(1, Math.max(0, usedBytes / (limitGb * GB)));
}

export { formatBytes, formatGb } from './format-size';

/** 注册表里明确只能在远程后端跑的环节（`flow_stages.py --remote-only` 的一项） */
export interface RemoteOnlyStage {
    id: string;
    reason: string;
    issue: number;
}

export interface RemoteOnlyState {
    stages: RemoteOnlyStage[];
    /** 读不到清单的原因（没有 flow_stages.py / 注册表坏）；这时 stages 为空，界面不得当成「没有仅远程环节」 */
    problem?: BackendProblem;
}

export const REMOTE_ONLY_REASON_MAX = 200;
const STAGE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/** `flow_stages.py --remote-only` 的输出：[{id, reason, issue}]；形状不对抛 BackendOutputError */
export function parseRemoteOnly(text: string): RemoteOnlyStage[] {
    let doc: unknown;
    try {
        doc = JSON.parse(text);
    } catch {
        throw new BackendOutputError('--remote-only did not print JSON');
    }
    if (!Array.isArray(doc)) {
        throw new BackendOutputError('--remote-only: not a list');
    }
    return doc.map(item => {
        if (!isRecord(item)) {
            throw new BackendOutputError('--remote-only: entry is not an object');
        }
        const { id, reason, issue } = item;
        if (typeof id !== 'string' || !STAGE_ID_RE.test(id)) {
            throw new BackendOutputError(`--remote-only: bad stage id ${JSON.stringify(id)}`);
        }
        if (typeof reason !== 'string' || reason.trim() === '' || reason.length > REMOTE_ONLY_REASON_MAX || CONTROL_RE.test(reason)) {
            throw new BackendOutputError(`--remote-only: stage ${id} has a bad reason`);
        }
        if (typeof issue !== 'number' || !Number.isInteger(issue) || issue <= 0) {
            throw new BackendOutputError(`--remote-only: stage ${id} has a bad issue number`);
        }
        return { id, reason, issue };
    });
}
