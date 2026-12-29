/**
 * 隔离模式。LF_ISOLATION=local|sandbox，缺省 local。
 * 判定逻辑与 gateway/guard.mjs 保持一致（两边各有一份同样真值表的测试）。
 */
export type IsolationMode = 'local' | 'sandbox';
export const ISOLATION_PATH = '/lf/isolation';

export class IsolationError extends Error {
    constructor(readonly code: string, message: string) {
        super(message);
    }
}

export function parseIsolation(value: string | undefined): IsolationMode {
    const v = (value ?? 'local').trim().toLowerCase();
    if (v !== 'local' && v !== 'sandbox') {
        throw new IsolationError('bad_isolation', `LF_ISOLATION=${JSON.stringify(value)} 无效，只接受 local 或 sandbox`);
    }
    return v;
}

/** 字面地址是否回环：127.0.0.0/8、::1、::ffff:127.x。空串 / 通配（0.0.0.0、::）都不是。 */
export function isLoopbackAddress(addr: string): boolean {
    const a = addr.trim().toLowerCase();
    if (a === '::1') {
        return true;
    }
    const v4 = a.startsWith('::ffff:') ? a.slice(7) : a;
    return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4);
}

export const NON_LOOPBACK_LOCAL_MESSAGE = (host: string | undefined) =>
    `LF_ISOLATION=local（本机模式，不隔离）只允许监听回环地址（127.0.0.1 / ::1），拒绝监听 ${host === undefined || host === '' ? '（未指定，等价于所有网卡）' : host}。` +
    '要对外提供服务请用 LF_ISOLATION=sandbox（走网关 + 沙箱）。';
