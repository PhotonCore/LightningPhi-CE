import { FLOW_STAGES_PATH, FlowRegistry, parseRegistry } from '../../common/flow-stages';

export interface RegistrySource {
    /** 此刻的工作区根（每次读取时现取，不缓存：根可能在 onDidChange 回调触发之前就已赋值） */
    root(): string | undefined;
    /** 后端随构建带的注册表快照（sandbox）；没有返回 undefined */
    bundled(root: string): Promise<string | undefined>;
    exists(path: string): Promise<boolean>;
    read(path: string): Promise<string>;
}

/**
 * 环节注册表的读取与并发控制。
 * - 工作区根每次读取时现取：SimRunsModel.root 在 refresh() 里先于 listRuns 赋值，而 onDidChange 要等 listRuns 返回才触发，
 *   网络有时延时，若只在回调里记根，早到的调用方会读出空注册表。
 * - reload() 返回时保证已是最新一次读取的结果：并发读取被后一次取代时，等到最新那次结束再返回。
 */
export class RegistryLoader {

    /** undefined = 仓库里没有注册表（或还没读）；有但读不出来 / 不合格是 { error } */
    registry: FlowRegistry | undefined;
    /** 最近一次读取时的工作区根 */
    root: string | undefined;
    protected loadSeq = 0;
    protected loading: Promise<void> | undefined;

    constructor(protected readonly source: RegistrySource, protected readonly onChange: () => void) { }

    async reload(silent = false): Promise<void> {
        const seq = ++this.loadSeq;
        this.loading = this.loadOnce(seq, silent);
        let waited: Promise<void> | undefined;
        do {
            waited = this.loading;
            await waited;
        } while (waited !== this.loading);
    }

    protected async loadOnce(seq: number, silent: boolean): Promise<void> {
        const root = this.source.root();
        this.root = root;
        let next: FlowRegistry | undefined;
        if (root) {
            const path = `${root}/${FLOW_STAGES_PATH}`;
            try {
                const bundled = await this.source.bundled(root).catch((): undefined => undefined);
                next = bundled !== undefined ? parseRegistry(bundled)
                    : await this.source.exists(path) ? parseRegistry(await this.source.read(path)) : undefined;
            } catch (e) {
                next = { error: e instanceof Error ? e.message : String(e) };
            }
        }
        if (seq === this.loadSeq) {
            const unchanged = silent && next === undefined && this.registry === undefined;
            this.registry = next;
            if (!unchanged) {
                this.onChange();
            }
        }
    }
}
