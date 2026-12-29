import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { Emitter } from '@theia/core/lib/common/event';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { ArtifactDef, ChartData, ManifestRead, ResultDir, TableData, buildChart, buildTable, layerPropsFor, loadResultDirs, loadRunManifests, toBase64 } from './run-artifacts';
import { fileServiceRunFs } from './run-fs';
import { SimRunExtensions } from './sim-run-extension';
import { SparamsChart, buildSparamsChart } from '../../common/siepic-result';

const RELOAD_DEBOUNCE_MS = 400;

/** 一次运行里某个环节目录的 manifest（结果目录没有环节，stage 为空） */
export type RunResult = ManifestRead & { stage: string; /** stage.json 登记的 pic_spec 产物（相对环节目录） */ specs?: string[]; /** 环节被磁盘配额终止：产物是半截的，不是通过的证据 */ incomplete?: true };

/**
 * Simulation 视图的运行结果（docs/mlir/03-layout.md §11.2 的 manifest.json）：选中的运行里每个环节目录一个 manifest，
 * 另有不在 out/runs/<run>/ 下的结果目录（pic/devices/<dev>/result 和扩展给出的目录，id = 相对仓库根的路径）。
 * 只读选中的那次运行；manifest.json 变了（防抖 400 ms）或环节状态变了就静默重读，内容没变不通知界面。
 */
@injectable()
export class RunArtifactModel {

    @inject(FileService)
    protected readonly fileService!: FileService;

    @inject(SimRunExtensions)
    protected readonly extensions!: SimRunExtensions;

    protected readonly onDidChangeEmitter = new Emitter<void>();
    readonly onDidChange = this.onDidChangeEmitter.event;

    root: string | undefined;
    resultDirs: ResultDir[] = [];
    loaded = false;
    protected pinned: string | undefined;
    protected pinnedResults: RunResult[] | undefined;
    protected reloadTimer: number | undefined;
    protected loadSeq = 0;
    protected pending: Promise<void> | undefined;
    protected again = false;
    /** 运行目录下的数据文件 → 文本；存 Promise，同一个文件在途时不重复读。只缓存文本：解析结果依赖产物的 columns / series 等，同一文件可被多个产物引用 */
    protected readonly textCache = new Map<string, Promise<string>>();
    /** 运行目录下的 PNG → data URL */
    protected readonly imageCache = new Map<string, Promise<string>>();

    @postConstruct()
    protected init(): void {
        this.fileService.onDidFilesChange(e => {
            if (this.root !== undefined && e.changes.some(c => c.resource.path.base === 'manifest.json' || c.resource.path.base === 'stage.json')) {
                window.clearTimeout(this.reloadTimer);
                this.reloadTimer = window.setTimeout(() => this.reload(), RELOAD_DEBOUNCE_MS);
            }
        });
    }

    /** 仓库根；变了（或第一次）就重读，没变什么都不做 */
    setRoot(root: string | undefined): void {
        if (root === this.root && this.loaded) {
            return;
        }
        this.root = root;
        this.resultDirs = [];
        this.pinnedResults = undefined;
        this.loaded = root === undefined;
        this.clearCaches();
        this.onDidChangeEmitter.fire();
        if (root !== undefined) {
            this.reload();
        }
    }

    /** 界面选中的运行（运行 id 或结果目录 id） */
    pin(id: string | undefined): void {
        if (id !== this.pinned) {
            this.pinned = id;
            this.pinnedResults = undefined;
            if (id !== undefined && this.root !== undefined && !this.isResultDir(id)) {
                this.reload();
            }
        }
    }

    isResultDir(id: string): boolean {
        return this.resultDirs.some(d => d.id === id);
    }

    /** 结果目录的绝对路径 */
    resultDirPath(id: string): string | undefined {
        return this.resultDirs.find(d => d.id === id)?.dir;
    }

    /** 该运行（或结果目录）的 manifest 读取结果；还没读到返回 undefined，读到了但没有 manifest 返回空数组 */
    resultsOf(id: string): RunResult[] | undefined {
        const dir = this.resultDirs.find(d => d.id === id);
        if (dir) {
            return [{ ...dir, stage: '' }];
        }
        return id === this.pinned ? this.pinnedResults : undefined;
    }

    /** 重读结果目录与选中运行的 manifest；正在读时复用同一次。读不出来整体按没有处理，不抛异常 */
    reload(): Promise<void> {
        if (this.pending) {
            this.again = true;
        } else if (this.root !== undefined) {
            const seq = ++this.loadSeq;
            const root = this.root;
            const pinned = this.pinned;
            this.pending = Promise.all([
                loadResultDirs(fileServiceRunFs(this.fileService), root, this.extensions.resultDirs()).catch((): ResultDir[] => []),
                pinned !== undefined && !pinned.includes('/')
                    ? loadRunManifests(fileServiceRunFs(this.fileService), `${root}/out/runs/${pinned}`).catch((): RunResult[] => [])
                    : Promise.resolve(undefined),
            ]).then(([dirs, results]) => {
                if (seq !== this.loadSeq || root !== this.root) {
                    return;
                }
                const changed = JSON.stringify([dirs, results]) !== JSON.stringify([this.resultDirs, this.pinned === pinned ? this.pinnedResults : undefined]);
                this.resultDirs = dirs;
                if (this.pinned === pinned) {
                    this.pinnedResults = results;
                }
                if (changed || !this.loaded) {
                    this.clearCaches();
                    this.loaded = true;
                    this.onDidChangeEmitter.fire();
                }
                this.loaded = true;
            }).finally(() => {
                this.pending = undefined;
                if (this.again) {
                    this.again = false;
                    this.reload();
                }
            });
        }
        return this.pending ?? Promise.resolve();
    }

    /** 产物的曲线数据（读 CSV 并解析）；读不出来或列对不上时 reject，由界面显示原因 */
    chart(dir: string, def: ArtifactDef): Promise<ChartData> {
        return this.text(`${dir}/${def.path}`).then(text => buildChart(def, text));
    }

    /** siepic_sim 的 sparams.json（环节目录 dir 下）→ 曲线数据；读不出来或形状不对时 reject，由界面显示原因 */
    sparams(dir: string): Promise<SparamsChart> {
        return this.text(`${dir}/sparams.json`).then(buildSparamsChart);
    }

    /** table 产物的表格数据（读 csv / json 并解析）；读不出来或列对不上时 reject，由界面显示原因 */
    table(dir: string, def: ArtifactDef): Promise<TableData> {
        return this.text(`${dir}/${def.path}`).then(text => buildTable(def, text));
    }

    protected text(path: string): Promise<string> {
        let p = this.textCache.get(path);
        if (!p) {
            p = this.fileService.read(FileUri.create(path)).then(c => c.value.toString());
            this.textCache.set(path, p);
        }
        return p;
    }

    /** 目录下的 PNG（相对路径，已由 manifest 解析检查过安全性），读成 data URL 给 <img> */
    image(dir: string, rel: string): Promise<string> {
        const path = `${dir}/${rel}`;
        let p = this.imageCache.get(path);
        if (!p) {
            p = this.fileService.readFile(FileUri.create(path)).then(c => `data:image/png;base64,${toBase64(c.value.buffer)}`);
            this.imageCache.set(path, p);
        }
        return p;
    }

    /** Layout 打开版图时用：manifest 里给这个版图配了图层属性文件（lyp）就返回它的绝对路径；没有返回 undefined。root 是版图所在的工作区根 */
    layerPropsFor(file: string, root: string | undefined = this.root): Promise<string | undefined> {
        return root === undefined ? Promise.resolve(undefined) : layerPropsFor(fileServiceRunFs(this.fileService), root, file).catch((): undefined => undefined);
    }

    protected clearCaches(): void {
        this.textCache.clear();
        this.imageCache.clear();
    }
}
