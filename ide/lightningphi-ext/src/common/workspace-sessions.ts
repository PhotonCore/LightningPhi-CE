import { IDE_CONFIG_FOLDER } from './ide-config-folder';

/**
 * 需求会话贯穿流程。一个工作区可以有多个需求会话（requirements/<会话>.req.json）；
 * 工作区的 .ide/ 下记录各环节之间传递的是哪些文件，以及当前活跃的会话：
 *   .ide/sessions.json      会话 → 需求、移交出去的探索规格（项目的来历记录，进 git）
 *   .ide/state.local.json   活跃会话等个人状态（.ide/.gitignore 排除，不进 git）
 * 数字 DSE 运行不另记：dse 环节的 stage.json 里 params.spec 就是它用的规格，按规格路径就能对上会话。
 * 光链路的运行不写规格文件（问题规格是表单参数），从文件推不出归属：IDE 起环节时把运行 id 记进当前会话。
 */
export const IDE_DIR = IDE_CONFIG_FOLDER;
export const SESSIONS_INDEX = `${IDE_DIR}/sessions.json`;
export const LOCAL_STATE = `${IDE_DIR}/state.local.json`;

export const WORKSPACE_SESSIONS_SERVICE_PATH = '/services/lightningflow/workspace-sessions';
export const WorkspaceSessionsService = Symbol('WorkspaceSessionsService');

export interface SessionRecord {
    /** 需求文件（相对工作区根） */
    requirements?: string;
    /** 移交出去的探索规格（相对工作区根），按写入时间先后 */
    specs: Array<{ file: string; at: string }>;
    /** 在这个会话里起过环节的运行（运行目录名），按第一次记录的先后 */
    runs?: string[];
}

export interface SessionsIndex {
    schema: 1;
    sessions: Record<string, SessionRecord>;
}

export interface LocalState {
    /** 活跃会话（需求文件名去掉 .req.json） */
    activeSession?: string;
}

export interface WorkspaceSessionsInfo {
    index: SessionsIndex;
    state: LocalState;
    /** DSE 的 flow.py 支持 --spec（DSE 仓库 ）：支持时每个会话写自己的规格文件，否则仍写 <workload>.json */
    dseSpecOption: boolean;
}

/** 流程里一次运行（DSE 或仿真）的摘要 */
export interface ChainRun {
    /** 运行目录名 */
    id: string;
    /** 相对工作区根 */
    dir: string;
    status: 'running' | 'pending' | 'done' | 'failed' | 'stopped';
    created?: string;
    /** 用的规格（相对根） */
    spec?: string;
    /** DSE：点数、可行点数、选定的设计点（dse/selected.json） */
    points?: number;
    feasible?: number;
    selected?: string;
    /** 仿真：设计点（相对根）、跑了哪些环节 */
    design?: string;
    stages?: string[];
}

/** 按记录归到会话的运行：链路 DSE 和逐环节运行 */
export interface ChainStageRun {
    id: string;
    dir: string;
    created?: string;
    /** 运行目录里有 stage.json 的环节，按开始时间先后 */
    stages: Array<{ name: string; status: ChainRun['status']; points?: number; feasible?: number }>;
}

/**
 * 一个会话的完整链路（ P2），全部从文件推出，不另存：
 * 需求 → 移交出去的规格 → 用这些规格的 DSE 运行（run.json 的 spec）→ 设计点（provenance.spec，DSE 选出的按 provenance.run 追到原规格）
 * → 用这些设计点的仿真运行（run.json 的 design）
 */
export interface SessionChain {
    session: string;
    requirements?: string;
    specs: Array<{ file: string; at: string; exists: boolean }>;
    dseRuns: ChainRun[];
    designs: Array<{ file: string; name: string; source?: string; run?: string }>;
    simRuns: ChainRun[];
    /** SessionRecord.runs 里还在的运行，扣掉上面按规格已经归上的 */
    stageRuns: ChainStageRun[];
}

export interface WorkspaceSessionsService {
    /** 推出一个会话的完整链路 */
    chain(root: string, session: string): Promise<SessionChain>;
    read(root: string): Promise<WorkspaceSessionsInfo>;
    /** 记下某个会话移交出去的规格（同一文件只记一次，更新时间） */
    recordSpec(root: string, session: string, requirements: string | undefined, spec: string): Promise<void>;
    /** 记下在某个会话里起过环节的运行（同一运行只记一次） */
    recordRun(root: string, session: string, run: string): Promise<void>;
    setActive(root: string, session: string | undefined): Promise<void>;
}

/** 会话自己的探索规格（DSE 支持 --spec 时用）：arch/<arch>/targets/<variant>/<workload>.<会话>.json */
export function sessionSpecRel(arch: string, variant: string, workload: string, session: string): string {
    return `arch/${arch}/targets/${variant}/${workload}.${session}.json`;
}
