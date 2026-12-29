import { FLOW_RUN_STAGE_ID } from './flow-tools';

/**
 * 会话工作区的 IDE 入口（设计 accel-dse docs/agent-session-workspace.md §4）。
 * 后端是 accel-dse 的 scripts/common/session.py：IDE 只调它的 create / list / touch / finish，不自己建 worktree。
 * 与 workspace-sessions.ts 的「需求会话」（.ide/sessions.json）无关。
 */
export const AGENT_SESSION_SERVICE_PATH = '/services/lightningflow/agent-session';
export const AgentSessionService = Symbol('AgentSessionService');

export const SESSION_TARGETS = ['pic', 'analog', 'epda'] as const;
export type SessionTarget = typeof SESSION_TARGETS[number];
export const isSessionTarget = (v: unknown): v is SessionTarget => (SESSION_TARGETS as readonly unknown[]).includes(v);

export const SESSION_OPEN_COMMAND = 'lightningflow.session.open';
export const SESSION_LIST_COMMAND = 'lightningflow.session.list';
export const SESSION_FINISH_COMMAND = 'lightningflow.session.finish';
export const SESSION_TOUCH_COMMAND = 'lightningflow.session.touch';

/** 会话内有活动时刷新 last_active 的最小间隔（ /：≤ 每 10 分钟一次） */
export const SESSION_TOUCH_INTERVAL_MS = 10 * 60_000;
/** IDE 能把会话置成的结束状态：done = 结束，failed = 丢弃（bench-kept 只由评测 harness 登记） */
export const SESSION_FINISH_STATUSES = ['done', 'failed'] as const;
export type SessionFinishStatus = typeof SESSION_FINISH_STATUSES[number];
export const isSessionFinishStatus = (v: unknown): v is SessionFinishStatus => (SESSION_FINISH_STATUSES as readonly unknown[]).includes(v);
/** 会话目录名：只放行 session.py 自己生成的字符，防止路径穿越 */
export const isSessionName = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v);

/**
 * 聊天要写文件且当前是共享默认工作区时：
 * auto = 不问，直接按缺省目标域自动建 plain 工作区并在新窗口打开（缺省）；ask = 提示一次（可选「留在当前工作区」）；always = 总是新开，但让用户选目标域
 */
export const SESSION_CONTINUE_PREF = 'lightningflow.session.continueInNewWorkspace';
export const SESSION_CONTINUE_MODES = ['auto', 'ask', 'always'] as const;
export type SessionContinueMode = typeof SESSION_CONTINUE_MODES[number];
export const SESSION_CONTINUE_DEFAULT: SessionContinueMode = 'auto';
export const parseContinueMode = (v: unknown): SessionContinueMode => (SESSION_CONTINUE_MODES as readonly unknown[]).includes(v) ? v as SessionContinueMode : SESSION_CONTINUE_DEFAULT;

/** auto 模式建会话用的目标域；epda 的 spec/ 复制清单是 pic 的超集（workspace_manifest.json），不会少给文件 */
export const SESSION_TARGET_PREF = 'lightningflow.session.defaultTarget';
export const SESSION_TARGET_DEFAULT: SessionTarget = 'epda';

/** session.py list --json 的一行（字段名同 .session.json；path / size_mb 是 list 补的） */
export interface SessionInfo {
    name: string;
    target: string;
    status: string;
    branch: string;
    /** UTC ISO，形如 2026-12-08T14:09:01Z */
    lastActive: string;
    sizeMb: number;
    path: string;
}

export interface SessionWorkspaceStatus {
    /** accel-dse 主仓库根（有 scripts/common/session.py）；不是 accel-dse 仓库时缺省 */
    repo?: string;
    /** 打开的工作区本身就是会话工作区时，会话名 */
    session?: string;
}

/** limit：失败是因为活跃会话数已达上限（用户要先结束 / 丢弃一个） */
export type SessionResult<T> = ({ ok: true } & T) | { ok: false; error: string; limit?: boolean };

export interface AgentSessionService {
    status(root: string): Promise<SessionWorkspaceStatus>;
    create(root: string, target: SessionTarget): Promise<SessionResult<{ path: string }>>;
    list(root: string): Promise<SessionResult<{ sessions: SessionInfo[] }>>;
    /** 刷新会话的 last_active（session.py touch） */
    touch(root: string, name: string): Promise<SessionResult<{}>>;
    /** 把会话置为已结束：done = 结束，failed = 丢弃（session.py finish；回收由 gc 按保留期做） */
    finish(root: string, name: string, status: SessionFinishStatus): Promise<SessionResult<{}>>;
}

/** 活动节流：距上一次 touch 尝试不足 interval 就不再发（失败也算一次，免得后端坏了时每次文件变化都重试） */
export class TouchThrottle {

    protected last: number | undefined;

    constructor(protected readonly intervalMs: number = SESSION_TOUCH_INTERVAL_MS) { }

    /** 返回 true = 现在该 touch */
    acquire(now: number): boolean {
        if (this.last !== undefined && now - this.last < this.intervalMs) {
            return false;
        }
        this.last = now;
        return true;
    }
}

/** 文件变化里不算「会话活动」的：session.py 自己写的 .session.json（含 .tmp），否则 touch 会自己触发自己；.git */
export function isSessionActivityPath(p: string): boolean {
    return !/(^|\/)\.session\.json(\.tmp)?$/.test(p) && !/(^|\/)\.git(\/|$)/.test(p);
}

/** 浏览器地址里带 #/路径 时以地址为准（README「构建与运行」） */
export function sessionWindowUrl(origin: string, workspacePath: string): string {
    return `${origin.replace(/\/+$/, '')}/#${workspacePath.startsWith('/') ? '' : '/'}${workspacePath}`;
}

/**
 * 聊天里「要写文件」的工具：Theia ai-ide 的文件写入 / 提议写入工具（id 与 @theia/ai-ide file-changeset-function-ids 一致，
 * spec 里对照）和逐环节运行（落 out/runs/）。需求提案写的是会话元数据，不算。
 * 商业侧还有自己写文件的工具（第二类题的 ws_write），在各自的定义文件里经 registerWriteToolId 登记。
 */
const writeToolIds = new Set<string>([
    'writeFileContent', 'writeFileReplacements', 'writeFileReplacements_Simple',
    'suggestFileContent', 'suggestFileReplacements', 'suggestFileReplacements_Simple',
    FLOW_RUN_STAGE_ID,
]);
export const WRITE_TOOL_IDS: ReadonlySet<string> = writeToolIds;

/** 登记一个会写文件的工具 id：聊天里它执行前也过会话工作区守卫 */
export function registerWriteToolId(id: string): void {
    writeToolIds.add(id);
}

export type WriteGuardChoice = SessionTarget | 'stay' | undefined;

export interface WriteGuardPeer {
    mode(): SessionContinueMode;
    /** auto 模式建会话用的目标域 */
    defaultTarget(): SessionTarget;
    /** accel-dse 仓库且打开的不是会话工作区 */
    isSharedWorkspace(): Promise<boolean>;
    /** 让用户选目标域；offerStay 时多一个「留在当前工作区」；关掉选择框返回 undefined */
    choose(offerStay: boolean): Promise<WriteGuardChoice>;
    /** 建会话并在新窗口打开 */
    start(target: SessionTarget): Promise<SessionResult<{ path: string }>>;
}

type Outcome = { proceed: true } | { proceed: false; message: string };

/**
 * 聊天工具写文件之前的守卫：在共享默认工作区里第一次要写时，auto 模式直接建 plain 会话工作区，ask / always 模式问一次
 * （同一聊天会话内；ask 里选「留在当前工作区」之后不再问）；建了新工作区就不执行这次写入，把结果如实告诉模型（写入没发生，在新窗口里重来）。
 * 建会话失败时同样不写：共享工作区不是 agent 的落脚点，原因如实回给模型，下一次写再试。
 */
export class WriteGuard {

    protected readonly stayed = new Set<string>();
    protected readonly inflight = new Map<string, Promise<Outcome>>();

    constructor(protected readonly peer: WriteGuardPeer) { }

    /** 返回 undefined = 照常执行；返回字符串 = 不执行，这段话作为工具结果 */
    async check(chatSessionId: string, toolId: string): Promise<string | undefined> {
        if (!WRITE_TOOL_IDS.has(toolId) || this.stayed.has(chatSessionId)) {
            return undefined;
        }
        // 模型可能并行发起多个写入：共用同一次提示
        let pending = this.inflight.get(chatSessionId);
        if (!pending) {
            pending = this.decide(chatSessionId).finally(() => this.inflight.delete(chatSessionId));
            this.inflight.set(chatSessionId, pending);
        }
        const outcome = await pending;
        return outcome.proceed ? undefined : outcome.message;
    }

    protected async decide(chatSessionId: string): Promise<Outcome> {
        if (!await this.peer.isSharedWorkspace()) {
            return { proceed: true };
        }
        const mode = this.peer.mode();
        if (mode === 'auto') {
            return this.create(this.peer.defaultTarget(), true);
        }
        const ask = mode === 'ask';
        const choice = await this.peer.choose(ask);
        if (choice === 'stay' || (choice === undefined && ask)) {
            this.stayed.add(chatSessionId);
            return { proceed: true };
        }
        if (choice === undefined) {
            return { proceed: false, message: blocked('the user dismissed the "continue in a new workspace" choice; nothing was written. Ask them how to proceed.') };
        }
        return this.create(choice, false);
    }

    protected async create(target: SessionTarget, automatic: boolean): Promise<Outcome> {
        const r = await this.peer.start(target);
        return r.ok
            ? { proceed: false, message: blocked(`${automatic ? 'a new session workspace was created automatically for this chat' : 'the user continues in a new session workspace'} (${r.path}), opened in a new window. Nothing was written in this workspace. Tell the user to repeat the request in the new window.`) }
            : { proceed: false, message: blocked(`a new session workspace could not be created: ${r.error}. Nothing was written. Tell the user the reason.`) };
    }
}

const blocked = (reason: string): string => JSON.stringify({ status: 'not_performed', reason });

/** 列表 / 选择框里的一行：名称 + 状态 / 大小 / 分支（plain 会话没有分支，省略）/ 最后活动 */
export function sessionDescription(s: SessionInfo): string {
    return [s.status, `${s.sizeMb.toFixed(1)} MB`, s.branch, s.lastActive].filter(Boolean).join(' · ');
}

/** 把 session.py list --json 的原始行整理成 SessionInfo；缺必填字段的行丢弃，按最后活动从新到旧 */
export function parseSessionList(raw: unknown): SessionInfo[] | undefined {
    if (!Array.isArray(raw)) {
        return undefined;
    }
    const out: SessionInfo[] = [];
    for (const r of raw) {
        if (!r || typeof r !== 'object') {
            continue;
        }
        const o = r as Record<string, unknown>;
        if (typeof o.name !== 'string' || typeof o.path !== 'string') {
            continue;
        }
        out.push({
            name: o.name,
            path: o.path,
            target: typeof o.target === 'string' ? o.target : '',
            status: typeof o.status === 'string' ? o.status : '',
            branch: typeof o.branch === 'string' ? o.branch : '',
            lastActive: typeof o.last_active === 'string' ? o.last_active : '',
            sizeMb: typeof o.size_mb === 'number' ? o.size_mb : 0,
        });
    }
    return out.sort((a, b) => b.lastActive.localeCompare(a.lastActive));
}
