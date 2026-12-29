import * as React from 'react';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { Emitter } from '@theia/core/lib/common/event';
import { backendFsPath } from './backend-fs-path';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { nls } from '@theia/core/lib/common/nls';
import { PaneStatus } from './pane/pane';
import { IndexKind, IndexStatus, IndexedFile, WorkspaceIndexService } from '../common/workspace-index-protocol';

const UPDATE_DELAY_MS = 300;
/** 定时全量核对的间隔 */
const VERIFY_MS = 5 * 60 * 1000;

/**
 * 前端的工作区文件索引：各视图从这里查文件，订阅 onDidChange 更新，不再各自遍历工作区。
 * Theia 文件监听报来的增删改路径攒一小会儿交给后端做增量更新；刷新按钮调 rescan() 全量重扫，所有视图一起更新。
 */
@injectable()
export class WorkspaceIndex {

    @inject(WorkspaceIndexService)
    protected readonly service!: WorkspaceIndexService;

    @inject(WorkspaceService)
    protected readonly workspace!: WorkspaceService;

    @inject(FileService)
    protected readonly fileService!: FileService;

    protected readonly onDidChangeEmitter = new Emitter<void>();
    /** 索引内容变了（增量更新、重扫、启动后核对出差异、换了工作区） */
    readonly onDidChange = this.onDidChangeEmitter.event;

    protected pending = new Set<string>();
    protected timer: number | undefined;
    /** 最近一次知道的各根的状态（截断提示用） */
    protected statuses: IndexStatus[] = [];

    @postConstruct()
    protected init(): void {
        this.fileService.onDidFilesChange(e => {
            for (const c of e.changes) {
                const p = backendFsPath(c.resource);
                if (!/\/\.(git|ide)(\/|$)/.test(p)) {
                    this.pending.add(p);
                }
            }
            if (this.pending.size) {
                window.clearTimeout(this.timer);
                this.timer = window.setTimeout(() => this.flush(), UPDATE_DELAY_MS);
            }
        });
        this.workspace.onWorkspaceChanged(() => this.settle());
        this.settle();
        window.setInterval(() => this.verify(), VERIFY_MS);
    }

    async roots(): Promise<string[]> {
        return (await this.workspace.roots).map(r => backendFsPath(r.resource));
    }

    async query(kinds: IndexKind[]): Promise<IndexedFile[]> {
        return this.service.query(await this.roots(), kinds);
    }

    /** 已知存在的文件（刚被打开的版图等）：不等文件监听，直接补进索引 */
    async note(file: string): Promise<void> {
        if (await this.service.update([file]).catch(() => false)) {
            this.onDidChangeEmitter.fire();
        }
    }

    /** 全量重扫，扫完通知所有视图 */
    async rescan(): Promise<void> {
        this.statuses = await this.service.rescan(await this.roots());
        this.onDidChangeEmitter.fire();
    }

    async status(): Promise<IndexStatus[]> {
        this.statuses = await this.service.status(await this.roots());
        return this.statuses;
    }

    /** 上次全量扫描被截断的根 */
    get truncated(): IndexStatus[] {
        return this.statuses.filter(s => s.truncated);
    }

    /** 启动 / 换工作区：旧索引先用着，等后台核对完，有差异再通知 */
    protected async settle(): Promise<void> {
        const roots = await this.roots();
        if (!roots.length) {
            return;
        }
        // 页面没开着的时候文件监听的事件没人转给后端（比如 IDE 空闲时在命令行里删了文件）：打开时先全量核对一次
        const settled = await this.service.settled(roots).catch(() => false);
        const verified = await this.service.verify(roots).catch(() => false);
        this.statuses = await this.service.status(roots).catch(() => this.statuses);
        if (settled || verified) {
            this.onDidChangeEmitter.fire();
        }
    }

    /** 定时全量核对：兜住文件监听漏掉的变化 */
    protected async verify(): Promise<void> {
        const roots = await this.roots();
        if (roots.length && await this.service.verify(roots).catch(() => false)) {
            this.statuses = await this.service.status(roots).catch(() => this.statuses);
            this.onDidChangeEmitter.fire();
        }
    }

    protected async flush(): Promise<void> {
        const paths = [...this.pending];
        this.pending.clear();
        if (await this.service.update(paths).catch(() => false)) {
            this.onDidChangeEmitter.fire();
        }
    }
}

/** 上次全量扫描撞上了时间 / 目录上限：列表可能不全 */
export function TruncatedNote(props: { statuses: IndexStatus[] }): React.ReactElement {
    const s = props.statuses[0];
    return <PaneStatus state='error' title={props.statuses.map(x => `${x.root}: ${x.dirs} dirs`).join('\n')}>
        {nls.localize('lightningflow/index/truncated', 'The workspace scan stopped at its limit after {0} folders; some files may be missing.', s.dirs.toLocaleString('en-US'))}
    </PaneStatus>;
}
