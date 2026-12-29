import * as dns from 'dns';
import * as http from 'http';
import { inject, injectable } from '@theia/core/shared/inversify';
import * as express from '@theia/core/shared/express';
import { BackendApplicationCliContribution, BackendApplicationContribution } from '@theia/core/lib/node';
import { allowedHosts, installHostGuard } from './host-guard';
import { SANDBOX_UNSUPPORTED, sandboxHooks } from './tool-backend/sandbox-hooks';
import { ISOLATION_PATH, IsolationError, IsolationMode, NON_LOOPBACK_LOCAL_MESSAGE, isLoopbackAddress, parseIsolation } from '../common/isolation';

export type LookupAll = (host: string) => Promise<Array<{ address: string }>>;

/** 主机名解析出的全部地址都是回环才算回环；空 / 通配 / 解析失败都不算。 */
export async function isLoopbackHost(host: string | undefined, lookup: LookupAll = h => dns.promises.lookup(h, { all: true })): Promise<boolean> {
    if (!host) {
        return false;
    }
    if (isLoopbackAddress(host)) {
        return true;
    }
    try {
        const all = await lookup(host);
        return all.length > 0 && all.every(a => isLoopbackAddress(a.address));
    } catch {
        return false;
    }
}

/** local 模式 + 非回环监听 → 抛 IsolationError。sandbox 模式不限制（前面有网关，且网关强制认证）。 */
export async function assertBindAllowed(mode: IsolationMode, host: string | undefined, lookup?: LookupAll): Promise<void> {
    if (mode === 'local' && !(await isLoopbackHost(host, lookup))) {
        throw new IsolationError('non_loopback_local', NON_LOOPBACK_LOCAL_MESSAGE(host));
    }
}

/**
 * 本机模式护栏：启动时检查 --hostname，监听后再核对实际绑定地址；不满足就直接让进程退出。
 * Theia 会吞掉 contribution 里的异常（只记日志、继续启动），所以这里必须自己 process.exit。
 * 同时提供只读的 GET /lf/isolation，前端用它决定是否显示“不隔离”横幅。
 */
@injectable()
export class IsolationGuard implements BackendApplicationContribution {

    @inject(BackendApplicationCliContribution)
    protected readonly cli!: BackendApplicationCliContribution;

    readonly mode: IsolationMode = IsolationGuard.readMode();

    protected static readMode(): IsolationMode {
        try {
            const mode = parseIsolation(process.env.LF_ISOLATION);
            // 公开版没有沙箱绑定：sandbox 模式启动即退出，不悄悄退回本机模式
            if (mode === 'sandbox' && !sandboxHooks()) {
                IsolationGuard.die(SANDBOX_UNSUPPORTED);
            }
            return mode;
        } catch (e) {
            IsolationGuard.die((e as Error).message);
        }
    }

    protected static die(message: string): never {
        process.stderr.write(`LightningFlow 启动被拒绝：${message}\n`);
        process.exit(78);
    }

    async initialize(): Promise<void> {
        try {
            await assertBindAllowed(this.mode, this.cli.hostname);
        } catch (e) {
            IsolationGuard.die((e as Error).message);
        }
    }

    configure(app: express.Application): void {
        app.get(ISOLATION_PATH, (_req, res) => {
            res.set('Cache-Control', 'no-store').json({ mode: this.mode });
        });
    }

    /** local 模式的 Host / Origin 校验：缺省只在没有沙箱绑定的安装（公开版）里开；LF_HOST_CHECK=1 强开、=0 关闭 */
    protected hostCheckEnabled(): boolean {
        const v = process.env.LF_HOST_CHECK;
        return this.mode === 'local' && (v === '1' || v !== '0' && !sandboxHooks());
    }

    onStart(server: http.Server | import('https').Server): void {
        if (this.hostCheckEnabled()) {
            installHostGuard(server, allowedHosts(process.env, this.cli.hostname), msg => console.warn(`[lightningphi] ${msg}`));
        }
        const check = (): void => {
            const addr = server.address();
            if (this.mode === 'local' && addr && typeof addr !== 'string' && !isLoopbackAddress(addr.address)) {
                IsolationGuard.die(NON_LOOPBACK_LOCAL_MESSAGE(addr.address));
            }
        };
        if (server.listening) {
            check();
        } else {
            server.once('listening', check);
        }
    }
}
