export type IsolationMode = 'local' | 'sandbox';

export const DEFAULT_TOOLS_SOCK = '/run/epda/tools.sock';

/** LF_ISOLATION=local|sandbox，缺省 local；不认识的值按 sandbox（fail-closed：宁可多拒绝也不放过平台路径） */
export function isolationMode(env: NodeJS.ProcessEnv = process.env): IsolationMode {
    const v = (env.LF_ISOLATION ?? 'local').trim().toLowerCase();
    return v === 'local' ? 'local' : 'sandbox';
}

export const toolsSockPath = (env: NodeJS.ProcessEnv = process.env): string => env.LF_TOOLS_SOCK || DEFAULT_TOOLS_SOCK;
