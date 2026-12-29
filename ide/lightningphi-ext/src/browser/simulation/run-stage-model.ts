import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { Emitter } from '@theia/core/lib/common/event';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { RunStages, StageRead, StageView, nextStaleAt, runView } from '../../common/run-stage';
import { ServerClock } from '../server-clock';
import { Expectation, awaitedView, expectationDeadline } from '../../common/flow-stages';
import { fileServiceRunFs } from './run-fs';
import { RunStageLoad, emptyLoad, loadRunStages } from './run-stage-load';

/** 兜底轮询：间隔、首次延迟、无事件也无 running 环节时的窗口长度 */
const POLL_MS = 1000;
const POLL_FIRST_MS = 400;
const POLL_WINDOW_MS = 60_000;
const RELOAD_DEBOUNCE_MS = 400;
/** IDE 启动环节后等 stage.json 出现的时间，超时仍没有就显示 failed（未产生 stage.json） */
export const EXPECT_TIMEOUT_MS = 60_000;

export interface RunStageEntry {
    id: string;
    read: StageRead;
    view: StageView;
}

const expectKey = (run: string, stage: string): string => `${run}\u0000${stage}`;

/**
 * out/runs/<run>/<环节>/stage.json 的读取与轮询（docs/mlir/03-layout.md §11.4）：Simulation 视图的 Runs 分节和 Run 标签页读它。
 * 文件变化（防抖 400 ms）重读；运行期新建的目录后端 watcher 常常来不及监听，看到 out/runs 下的新建事件就开一个 60 s 的兜底轮询窗口；
 * running 环节的心跳过期时到点重画。读取方不改写 stage.json。
 */
@injectable()
export class RunStageModel {

    @inject(FileService)
    protected readonly fileService!: FileService;

    @inject(ServerClock)
    protected readonly clock!: ServerClock;

    protected readonly onDidChangeEmitter = new Emitter<void>();
    readonly onDidChange = this.onDidChangeEmitter.event;

    /** 关心的环节 id：至少有一个这类环节的运行先占读取名额（见 loadRunStages 的 prefer）；缺省不偏向 */
    protected readonly preferStages: readonly string[] | undefined = undefined;

    loaded = false;
    protected load: RunStageLoad = emptyLoad();
    protected root: string | undefined;
    protected pinned: string | undefined;
    protected reloadTimer: number | undefined;
    protected staleTimer: number | undefined;
    protected pollTimer: number | undefined;
    /** 兜底轮询的截止时间：到这个时刻为止每 POLL_MS 重读一次，有 running 环节时顺延 */
    protected pollUntil = 0;
    /** 每次重读 +1；轮询的结果在重读期间过期就丢弃 */
    protected loadSeq = 0;
    protected pending: Promise<void> | undefined;
    protected readonly expected = new Map<string, Expectation>();
    /** 读的过程中又有变化：读完再读一次 */
    protected again = false;

    @postConstruct()
    protected init(): void {
        this.fileService.onDidFilesChange(e => {
            if (this.root === undefined) {
                return;
            }
            if (e.changes.some(c => c.resource.path.base === 'stage.json')) {
                window.clearTimeout(this.reloadTimer);
                this.reloadTimer = window.setTimeout(() => this.reload(), RELOAD_DEBOUNCE_MS);
            }
            // 页面打开后才新建的 out/runs/<run>/ 子目录，后端 watcher（inotify）常常来不及给它挂监听，里面的 stage.json 不会有事件；
            // 能收到的只有 out、out/runs、out/runs/<run> 的创建。看到这类事件就进入轮询窗口兜底
            if (e.changes.some(c => /\/out(\/runs(\/|$)|$)/.test(c.resource.path.toString()))) {
                this.armPoll(POLL_FIRST_MS);
            }
        });
        // 时钟偏移同步完成（启动、重连）：过期判定和到点重画的时刻都要按新偏移重算
        this.clock.onDidChange(() => {
            this.scheduleStaleCheck();
            this.onDidChangeEmitter.fire();
        });
    }

    /** 过期判据用的「现在」：后端时钟（浏览器时钟 + 同步到的偏移），与写入方同机时 updated 才可比 */
    now(): number {
        return this.clock.now();
    }

    /** 仓库根；变了（或第一次）就重读，没变什么都不做 */
    setRoot(root: string | undefined): void {
        if (root === this.root && this.loaded) {
            return;
        }
        this.root = root;
        this.load = emptyLoad();
        this.loaded = root === undefined;
        this.onDidChangeEmitter.fire();
        if (root !== undefined) {
            this.reload();
        }
    }

    /** 界面选中的运行：不在读取范围（最近 20 个）之内时也读它 */
    pin(id: string | undefined): void {
        if (id !== this.pinned) {
            this.pinned = id;
            if (id !== undefined && !this.load.runs.has(id) && this.root !== undefined) {
                this.reload();
            }
        }
    }

    /** 有 stage.json 但超出读取上限、没有列出的运行个数 */
    hiddenRuns(): number {
        return this.load.hidden;
    }

    has(id: string): boolean {
        return this.load.runs.has(id);
    }

    /** 有 stage.json 的运行 id，最近活动的在前 */
    runIds(): string[] {
        return [...this.load.runs.keys()];
    }

    /**
     * 该运行各环节（按环节 id 排序）的原始读取与判定；运行不在已读的范围里返回空数组。
     * IDE 启动过的环节（expect）即使还没有 stage.json 也在内：等待中显示 probing，超时显示 failed；上一次留下的 stage.json（时间早于启动时刻）不算这次的结果
     */
    entries(id: string, now = this.now()): RunStageEntry[] {
        const stages: RunStages = this.load.runs.get(id) ?? {};
        const ids = new Set(Object.keys(stages));
        for (const k of this.expected.keys()) {
            const [run, stage] = k.split('\u0000');
            if (run === id) {
                ids.add(stage);
            }
        }
        return [...ids].sort().map(stageId => ({ id: stageId, ...awaitedView(stages[stageId], this.expected.get(expectKey(id, stageId)), now) }));
    }

    /** IDE 刚启动了这个环节：从现在起等它的 stage.json（超时仍没有 → failed） */
    expect(run: string, stage: string, timeoutMs = EXPECT_TIMEOUT_MS): void {
        this.expected.set(expectKey(run, stage), { since: this.now(), timeoutMs });
        this.scheduleStaleCheck();
        this.onDidChangeEmitter.fire();
    }

    /** IDE 启动的进程结束了；failure 是异常结束的原因：stage.json 没出现或还停在 running / pending 时按它显示 failed */
    settle(run: string, stage: string, failure?: string, stopped = false): void {
        const cur = this.expected.get(expectKey(run, stage));
        if (cur) {
            this.expected.set(expectKey(run, stage), { ...cur, failure, stopped });
            this.scheduleStaleCheck();
            this.onDidChangeEmitter.fire();
        }
    }

    /** 该运行的汇总：任一失败 → failed，否则任一在跑 → probing，否则有完成的 → ready，否则 planned */
    runSummary(id: string, now = this.now()): StageView {
        return runView(this.entries(id, now).map(e => e.view));
    }

    /** 重新读；正在读时复用同一次。读不出来整体按没有处理，不抛异常 */
    reload(): Promise<void> {
        if (this.pending) {
            this.again = true;
        } else if (this.root !== undefined) {
            const seq = ++this.loadSeq;
            const root = this.root;
            this.pending = loadRunStages(fileServiceRunFs(this.fileService), root, this.pinned, this.preferStages).catch(() => emptyLoad()).then(load => {
                if (seq === this.loadSeq && root === this.root) {
                    this.load = load;
                }
            }).finally(() => {
                this.pending = undefined;
                this.loaded = true;
                if (this.hasLive()) {
                    this.armPoll();
                }
                this.scheduleStaleCheck();
                this.onDidChangeEmitter.fire();
                if (this.again) {
                    this.again = false;
                    this.reload();
                }
            });
        }
        return this.pending ?? Promise.resolve();
    }

    /** 有 running 且心跳没过期的环节（过期的已经显示 failed，不再靠轮询等它变化） */
    protected hasLive(): boolean {
        const now = this.now();
        return [...this.load.runs.keys()].some(id => this.entries(id, now).some(e => e.read && !('unreadable' in e.read) && e.read.status === 'running' && e.view.state === 'probing'));
    }

    /** running 环节的心跳过期时，没有任何文件事件，到点主动重画一次 */
    protected scheduleStaleCheck(): void {
        window.clearTimeout(this.staleTimer);
        const deadlines = [...this.load.runs.values()].map(s => nextStaleAt(s)).filter((t): t is number => t !== undefined && t > this.now());
        for (const [k, w] of this.expected) {
            const [run, stage] = k.split('\u0000');
            const t = expectationDeadline(this.load.runs.get(run)?.[stage], w);
            if (t !== undefined) {
                deadlines.push(t);
            }
        }
        if (deadlines.length) {
            this.staleTimer = window.setTimeout(() => {
                this.scheduleStaleCheck();
                this.onDidChangeEmitter.fire();
            }, Math.max(0, Math.min(...deadlines) - this.now()) + 50);
        }
    }

    /** 开启（或顺延）兜底轮询窗口：窗口内每 POLL_MS 静默重读一次，内容有变化才通知界面；只在窗口内轮询，空闲时不读 */
    protected armPoll(firstDelayMs = POLL_MS): void {
        this.pollUntil = Math.max(this.pollUntil, Date.now() + POLL_WINDOW_MS);
        if (this.pollTimer === undefined) {
            this.pollTimer = window.setTimeout(() => this.pollTick(), firstDelayMs);
        }
    }

    protected async pollTick(): Promise<void> {
        this.pollTimer = undefined;
        await this.pollOnce().catch((): void => undefined);
        if (this.hasLive()) {
            this.pollUntil = Math.max(this.pollUntil, Date.now() + POLL_WINDOW_MS);
        }
        if (Date.now() < this.pollUntil && this.pollTimer === undefined) {
            this.pollTimer = window.setTimeout(() => this.pollTick(), POLL_MS);
        }
    }

    /** 静默重读：结果和现有的相同就什么都不做；整体重读在途或期间发生过则放弃 */
    async pollOnce(): Promise<void> {
        if (this.root === undefined || !this.loaded || this.pending) {
            return;
        }
        const seq = this.loadSeq;
        const root = this.root;
        const next = await loadRunStages(fileServiceRunFs(this.fileService), root, this.pinned, this.preferStages);
        const snapshot = (l: RunStageLoad) => JSON.stringify([l.hidden, ...l.runs]);
        if (seq !== this.loadSeq || root !== this.root || this.pending || snapshot(next) === snapshot(this.load)) {
            return;
        }
        this.load = next;
        this.scheduleStaleCheck();
        this.onDidChangeEmitter.fire();
    }
}
