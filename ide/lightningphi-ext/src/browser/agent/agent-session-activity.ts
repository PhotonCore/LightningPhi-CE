import { inject, injectable } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { backendFsPath } from '../backend-fs-path';
import { AgentSessionService, TouchThrottle, isSessionActivityPath } from '../../common/agent-session';

/**
 * 会话内有活动就刷新后端的 last_active（session.py touch，节流 ≤ 每 10 分钟一次）。
 * 活动 = 打开会话工作区、工作区里的文件变化（保存、flow 环节落盘、agent 写文件）、聊天里 agent 执行工具。
 * 只在会话工作区里生效；共享默认工作区不是会话，什么都不做。
 */
@injectable()
export class AgentSessionActivity implements FrontendApplicationContribution {

    @inject(AgentSessionService)
    protected readonly service!: AgentSessionService;

    @inject(WorkspaceService)
    protected readonly workspace!: WorkspaceService;

    @inject(FileService)
    protected readonly files!: FileService;

    protected readonly throttle = new TouchThrottle();
    protected current: Promise<{ root: string; name: string } | undefined> | undefined;
    protected ended = false;

    onStart(): void {
        this.files.onDidFilesChange(e => {
            if (e.changes.some(c => isSessionActivityPath(c.resource.path.toString()))) {
                this.note();
            }
        });
        this.note();
    }

    /** 会话被结束 / 丢弃后不再 touch（否则 last_active 被拖新，已结束会话的保留期会被无谓延长） */
    markEnded(name: string): void {
        this.current?.then(c => { if (c?.name === name) { this.ended = true; } });
    }

    note(): void {
        if (this.ended || !this.throttle.acquire(Date.now())) {
            return;
        }
        void this.touch();
    }

    protected session(): Promise<{ root: string; name: string } | undefined> {
        this.current ??= (async () => {
            const r = (await this.workspace.roots)[0];
            const root = r && backendFsPath(r.resource);
            const status = root ? await this.service.status(root).catch(() => undefined) : undefined;
            return root && status?.session ? { root, name: status.session } : undefined;
        })();
        return this.current;
    }

    protected async touch(): Promise<void> {
        const s = await this.session();
        if (!s || this.ended) {
            return;
        }
        const r = await this.service.touch(s.root, s.name).catch(e => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }));
        if (!r.ok) {
            console.warn(`session touch failed: ${r.error}`);
        }
    }
}
