import { IsolationMode } from './mode';

/** tools.sock 的 POST /v1/tool/<name>：driver 工具 = 一个流程环节（pic / drv / …），产物写到 <工作区>/runs/<run>/ */
export interface ToolCall {
    name: string;
    run: string;
    params?: Record<string, unknown>;
    /** 数字域 flow.py 环节的用户设计点 / 规格 / --force；只有工作区模式的启动用（命令要改写，原命令里的这些参数带不过去） */
    design?: string;
    spec?: string;
    force?: boolean;
}

export type ToolStatus = 'ok' | 'failed' | 'timeout' | 'rejected' | 'killed' | 'cancelled';

export interface ToolResult {
    run_id: string;
    status: ToolStatus;
    /** 相对 runs/<run>/ */
    artifacts: string[];
    exit_code?: number | null;
    wall_s?: number;
    error?: string;
    [extra: string]: unknown;
}

export interface ToolInfo {
    name: string;
    class: 'driver' | 'exec';
    stage?: string;
    pdk: string[];
    /** exec 工具现在可选的 PDK：本安装里已装、可挂进执行沙箱的公开 PDK id（不含路径） */
    pdk_choices?: string[];
    timeout_s?: number;
    available: boolean;
    blocked_params?: string[];
    params_schema?: unknown;
}

export type ToolErrorCode =
    | 'unavailable'     // tools.sock 连不上 / 服务 5xx
    | 'bad_request'     // 400 / 422：参数不合规、工作区被拒
    | 'forbidden'       // 403
    | 'unknown_tool'    // 404
    | 'conflict'        // 409：run_id 正在运行 / 目录已存在
    | 'too_large'       // 413
    | 'busy'            // 429
    | 'denied'          // 本进程在 sandbox 模式下拒绝平台路径
    | 'protocol';       // 回包不是约定的形状

export class ToolBackendError extends Error {
    constructor(readonly code: ToolErrorCode, message: string, readonly http?: number) {
        super(message);
        this.name = 'ToolBackendError';
    }
}

/** 一次流程环节启动：本机模式用 command（registry 的命令行），sandbox 模式只用 tool（命令在平台侧，S 里不存在） */
export interface StageLaunch {
    key: string;
    root: string;
    command: string;
    logFile: string;
    what: string;
    env?: Record<string, string>;
    tool?: ToolCall;
}

export interface ToolBackend {
    readonly mode: IsolationMode;
    /** 平台可调的工具清单（local：不查询，返回 undefined） */
    tools(): Promise<ToolInfo[] | undefined>;
    /** 同步调一个工具，直到服务回包 */
    call(call: ToolCall, signal?: AbortSignal): Promise<ToolResult>;
    /** 取消一次进行中的调用（DELETE /v1/tool/<name>/<run_id>）；local 模式没有 */
    cancel?(name: string, run: string): Promise<void>;
}

/** 把一次 exec 工具调用当作 FlowProcesses 的一次运行起（sandbox 模式的 FlowProcesses 实现它；local 模式没有） */
export interface ExecStarter {
    startExec(key: string, tool: ToolCall, what: string, onExit: (exit: { code: number; message: string; stopped: boolean }) => Promise<void>): Promise<void>;
}

export const ToolBackend = Symbol('ToolBackend');
