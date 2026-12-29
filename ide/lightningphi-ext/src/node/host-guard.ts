import * as http from 'http';
import { isLoopbackAddress } from '../common/isolation';

/**
 * 本机模式没有登录。浏览器里的任何网页都能向 127.0.0.1:<端口> 发请求，所以这里校验两个请求头：
 *  - Host：必须是回环地址 / localhost / 用户明确列出的主机名。DNS 重绑定时攻击页的 Host 是攻击者的域名，被拒；
 *  - Origin（有的话）：修改类请求（POST 等）和 WebSocket 升级的来源页必须也是上面这些主机，别的网站不能替用户的浏览器发起写操作。
 * 只读请求（GET / HEAD / OPTIONS）不查 Origin：同源导航和图片、脚本加载不带它，跨站读取又受浏览器同源策略挡着。
 */

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** "host:port" / "[::1]:3000" / "localhost" → 小写主机名（IPv6 去掉方括号）；解析不出返回 undefined */
export function hostnameOf(hostHeader: string | undefined): string | undefined {
    if (!hostHeader) {
        return undefined;
    }
    const v = hostHeader.trim().toLowerCase();
    const m = /^\[([0-9a-f:.]+)\](?::\d+)?$/.exec(v) ?? /^([a-z0-9._-]+)(?::\d+)?$/.exec(v);
    return m?.[1];
}

/** 额外允许的主机名：THEIA_HOSTS（Theia 自己用的 host[:port] 列表）、LF_ALLOWED_HOSTS，以及监听的 --hostname */
export function allowedHosts(env: NodeJS.ProcessEnv = process.env, listenHost?: string): Set<string> {
    const out = new Set<string>();
    for (const item of [...(env.THEIA_HOSTS ?? '').split(','), ...(env.LF_ALLOWED_HOSTS ?? '').split(','), listenHost ?? '']) {
        const h = hostnameOf(item);
        if (h) {
            out.add(h);
        }
    }
    return out;
}

export function isAllowedHostname(name: string | undefined, extra: ReadonlySet<string>): boolean {
    return !!name && (name === 'localhost' || name.endsWith('.localhost') || isLoopbackAddress(name) || extra.has(name));
}

/** 请求不该放行时返回原因，否则 undefined */
export function rejectReason(req: Pick<http.IncomingMessage, 'headers' | 'method'>, extra: ReadonlySet<string>, upgrade = false): string | undefined {
    const host = hostnameOf(req.headers.host);
    if (!isAllowedHostname(host, extra)) {
        return `Host ${JSON.stringify(req.headers.host ?? '')} is not allowed`;
    }
    const origin = req.headers.origin;
    if (origin !== undefined && (upgrade || !SAFE_METHODS.has((req.method ?? 'GET').toUpperCase()))) {
        let originHost: string | undefined;
        try {
            originHost = hostnameOf(new URL(origin).host);
        } catch {
            originHost = undefined;
        }
        if (!isAllowedHostname(originHost, extra)) {
            return `Origin ${JSON.stringify(origin)} is not allowed`;
        }
    }
    return undefined;
}

/**
 * 在 HTTP 服务器的 request / upgrade 事件上加校验：不通过的请求直接回 403（升级请求断开连接），不到达任何监听者。
 * 用重写 emit 的办法，这样不论别的监听者什么时候挂上都在它前面。
 */
export function installHostGuard(server: http.Server | import('https').Server, extra: ReadonlySet<string>, log: (msg: string) => void = () => undefined): void {
    const emit = server.emit.bind(server) as (event: string | symbol, ...args: unknown[]) => boolean;
    const seen = new Set<string>();
    const note = (why: string): void => {
        if (!seen.has(why) && seen.size < 50) {
            seen.add(why);
            log(`rejected a request: ${why}. Set THEIA_HOSTS or LF_ALLOWED_HOSTS to allow another host name.`);
        }
    };
    (server as { emit: unknown }).emit = (event: string | symbol, ...args: unknown[]): boolean => {
        if (event === 'request') {
            const [req, res] = args as [http.IncomingMessage, http.ServerResponse];
            const why = rejectReason(req, extra, !!req.headers.upgrade);
            if (why) {
                note(why);
                res.writeHead(403, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }).end(`Forbidden: ${why}.\n`);
                return true;
            }
        } else if (event === 'upgrade') {
            const [req, socket] = args as [http.IncomingMessage, import('net').Socket];
            const why = rejectReason(req, extra, true);
            if (why) {
                note(why);
                socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
                return true;
            }
        }
        return emit(event, ...args);
    };
}
