import { ToolBackend, ToolBackendError, ToolCall, ToolInfo, ToolResult } from './types';

/** local 模式：环节由 FlowProcesses 按 registry 的命令行直接起进程，没有 tools.sock 可调 */
export class LocalToolBackend implements ToolBackend {
    readonly mode = 'local' as const;

    async tools(): Promise<ToolInfo[] | undefined> {
        return undefined;
    }

    async call(call: ToolCall): Promise<ToolResult> {
        throw new ToolBackendError('unavailable', `tool "${call.name}" is only callable through tools.sock in sandbox mode (LF_ISOLATION=sandbox)`);
    }
}
