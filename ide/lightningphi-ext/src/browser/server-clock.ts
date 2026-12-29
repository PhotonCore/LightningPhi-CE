import { inject, injectable } from '@theia/core/shared/inversify';
import { Emitter } from '@theia/core/lib/common/event';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { ConnectionStatus, ConnectionStatusService } from '@theia/core/lib/browser/connection-status-service';
import { ServerClockService, clockOffset } from '../common/server-clock-protocol';

/**
 * 后端时钟的偏移（契约 §11.4）：连接建立与重连时向后端取一次时间，记下 offset = 后端时钟 - 浏览器时钟；
 * now() = Date.now() + offset 给 stage.json 的过期判据用。取不到时 offset 保持原值（首次为 0，即退化为浏览器时钟）。
 * 前提是写入方与 IDE 后端同机 / 同容器；不同机时退化为浏览器时钟与写入方时钟的比较，时钟差需 < 60 s。
 */
@injectable()
export class ServerClock implements FrontendApplicationContribution {

    @inject(ServerClockService)
    protected readonly service!: ServerClockService;

    @inject(ConnectionStatusService)
    protected readonly connection!: ConnectionStatusService;

    protected _offset = 0;
    protected readonly onDidChangeEmitter = new Emitter<void>();
    /** offset 变了（同步后）；订阅方据此重算过期定时器、重画 */
    readonly onDidChange = this.onDidChangeEmitter.event;

    get offset(): number {
        return this._offset;
    }

    now(): number {
        return Date.now() + this._offset;
    }

    onStart(): void {
        this.sync();
        let online = this.connection.currentStatus === ConnectionStatus.ONLINE;
        this.connection.onStatusChange(status => {
            const wasOnline = online;
            online = status === ConnectionStatus.ONLINE;
            if (online && !wasOnline) {
                this.sync();
            }
        });
    }

    /** 取一次后端时间；失败（后端不可达、旧后端没有这个方法）保持原 offset，不抛异常 */
    async sync(): Promise<void> {
        try {
            const t0 = Date.now();
            const serverNow = await this.service.getServerTime();
            const offset = clockOffset(t0, serverNow, Date.now());
            if (Number.isFinite(offset) && offset !== this._offset) {
                this._offset = offset;
                this.onDidChangeEmitter.fire();
            }
        } catch {
            // 保持原 offset
        }
    }
}
