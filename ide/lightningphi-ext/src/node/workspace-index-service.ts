import * as fs from 'fs';
import * as path from 'path';
import { injectable } from '@theia/core/shared/inversify';
import { INDEX_FILE, IndexKind, IndexStatus, IndexedFile, WorkspaceIndexService, indexKind, isSandboxTempRun } from '../common/workspace-index-protocol';

/** 一次全量扫描的上限：只在后台扫一次、结果缓存，所以比各视图原来的 3 秒宽 */
const MAX_DIRS = 50000;
const MAX_MS = 10000;
const SKIP_DIRS = new Set(['node_modules', '__pycache__']);
/** out、build* 这类生成目录往往几百个子目录：排到最后扫，时间预算先花在源码目录上 */
const BULKY_DIRS = /^(out|build\w*|runs|work|sim_build)$/;
/** 索引格式；类型集合变了（加了 waveform）也要升，旧文件作废重扫 */
const INDEX_VERSION = 2;
const PERSIST_DELAY_MS = 1000;

/** 不进索引的目录：隐藏目录、node_modules；out/xschem/ 是 Xschem 查看器导出的 SVG 和网表，<名字>.lvs/ 是 LVS 结果，runs/sb-* 是沙箱工具的一次性运行目录，都不是设计文件 */
export function skipDir(name: string, parent: string): boolean {
    return name.startsWith('.') || SKIP_DIRS.has(name) || (name === 'xschem' && path.basename(parent) === 'out') || name.endsWith('.lvs')
        // 一次性沙箱运行目录：里面的 GDS、抽出的网表不是设计文件
        || (path.basename(parent) === 'runs' && isSandboxTempRun(name));
}

interface RootIndex {
    root: string;
    files: Map<string, IndexedFile>;
    scannedAt?: string;
    truncated: boolean;
    dirs: number;
    fromDisk: boolean;
    scan?: Promise<boolean>;
    /** 第一次使用时的加载 / 扫描；并发的查询等同一个，不能拿到还没填好的空索引（ 第 2 条） */
    ready?: Promise<void>;
    persistTimer?: NodeJS.Timeout;
}

interface IndexJson {
    version: number;
    root: string;
    scannedAt?: string;
    truncated: boolean;
    dirs: number;
    /** [相对路径, 类型, 大小, 修改时间] */
    files: Array<[string, IndexKind, number, number]>;
}

@injectable()
export class WorkspaceIndexServiceImpl implements WorkspaceIndexService {

    protected readonly roots = new Map<string, RootIndex>();

    async query(roots: string[], kinds: IndexKind[]): Promise<IndexedFile[]> {
        const want = new Set(kinds);
        const out: IndexedFile[] = [];
        for (const root of roots) {
            const r = await this.ensure(root);
            for (const f of r.files.values()) {
                if (want.has(f.kind)) {
                    out.push(f);
                }
            }
        }
        return out.sort((a, b) => a.file.localeCompare(b.file));
    }

    async status(roots: string[]): Promise<IndexStatus[]> {
        return Promise.all(roots.map(async root => this.statusOf(await this.ensure(root))));
    }

    async rescan(roots: string[]): Promise<IndexStatus[]> {
        const out: IndexStatus[] = [];
        for (const root of roots) {
            const r = this.get(root);
            // 已经在扫的那次可能是文件变化之前开始的：等它结束再扫一遍
            await r.scan;
            await this.scan(r);
            out.push(this.statusOf(r));
        }
        return out;
    }

    async verify(roots: string[]): Promise<boolean> {
        let changed = false;
        for (const root of roots) {
            const r = this.roots.get(root);
            if (r) {
                await r.scan;
                changed = (await this.scan(r)) || changed;
            }
        }
        return changed;
    }

    async settled(roots: string[]): Promise<boolean> {
        let changed = false;
        for (const root of roots) {
            const r = this.roots.get(root);
            if (r?.scan) {
                changed = (await r.scan) || changed;
            }
        }
        return changed;
    }

    async update(paths: string[]): Promise<boolean> {
        const touched = new Set<RootIndex>();
        for (const p of new Set(paths)) {
            const r = [...this.roots.values()].find(x => p.startsWith(`${x.root}/`));
            if (!r || this.excluded(r.root, p)) {
                continue;
            }
            if (await this.updateOne(r, p)) {
                touched.add(r);
            }
        }
        touched.forEach(r => this.schedulePersist(r));
        return touched.size > 0;
    }

    protected statusOf(r: RootIndex): IndexStatus {
        return { root: r.root, scannedAt: r.scannedAt, truncated: r.truncated, dirs: r.dirs, files: r.files.size, scanning: !!r.scan, fromDisk: r.fromDisk };
    }

    protected get(root: string): RootIndex {
        let r = this.roots.get(root);
        if (!r) {
            r = { root, files: new Map(), truncated: false, dirs: 0, fromDisk: false };
            this.roots.set(root, r);
        }
        return r;
    }

    /** 第一次用这个根：有 file-index.json 就先用它并在后台核对，没有就扫完再返回 */
    protected async ensure(root: string): Promise<RootIndex> {
        const r = this.get(root);
        r.ready ??= this.load(r).then(async loaded => {
            const scan = this.scan(r);
            if (!loaded) {
                await scan;
            }
        });
        await r.ready;
        return r;
    }

    protected async load(r: RootIndex): Promise<boolean> {
        try {
            const data = JSON.parse(await fs.promises.readFile(path.join(r.root, INDEX_FILE), 'utf8')) as IndexJson;
            if (data.version !== INDEX_VERSION || !Array.isArray(data.files)) {
                return false;
            }
            for (const [rel, kind, size, mtime] of data.files) {
                const file = path.join(r.root, rel);
                r.files.set(file, { file, kind, size, mtime });
            }
            Object.assign(r, { scannedAt: data.scannedAt, truncated: !!data.truncated, dirs: data.dirs ?? 0, fromDisk: true });
            return true;
        } catch {
            return false;
        }
    }

    /** 全量扫描；同一个根同时只有一次。返回索引是否变了 */
    protected scan(r: RootIndex): Promise<boolean> {
        if (r.scan) {
            return r.scan;
        }
        r.scan = this.walk(r.root, r.root).then(res => {
            const changed = !sameFiles(r.files, res.files);
            Object.assign(r, { files: res.files, truncated: res.truncated, dirs: res.dirs, scannedAt: new Date().toISOString(), fromDisk: false });
            if (changed || !fs.existsSync(path.join(r.root, INDEX_FILE))) {
                this.schedulePersist(r, 0);
            }
            return changed;
        }).finally(() => { r.scan = undefined; });
        return r.scan;
    }

    /** 广度优先遍历 start（在 root 之下），生成目录排到最后 */
    protected async walk(root: string, start: string, maxMs = MAX_MS): Promise<{ files: Map<string, IndexedFile>; truncated: boolean; dirs: number }> {
        const files = new Map<string, IndexedFile>();
        const began = Date.now();
        const queue = [start];
        const bulky: string[] = [];
        let dirs = 0;
        while (queue.length || bulky.length) {
            if (dirs >= MAX_DIRS || Date.now() - began > maxMs) {
                return { files, truncated: true, dirs };
            }
            if (!queue.length) {
                queue.push(...bulky.splice(0));
            }
            const dir = queue.shift()!;
            dirs++;
            const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
            for (const e of entries) {
                const p = path.join(dir, e.name);
                if (e.isDirectory()) {
                    if (!skipDir(e.name, dir)) {
                        (BULKY_DIRS.test(e.name) ? bulky : queue).push(p);
                    }
                } else if (e.isFile()) {
                    const kind = indexKind(e.name);
                    if (kind) {
                        const st = await fs.promises.stat(p).catch(() => undefined);
                        if (st) {
                            files.set(p, { file: p, kind, size: st.size, mtime: Math.round(st.mtimeMs) });
                        }
                    }
                }
            }
        }
        return { files, truncated: false, dirs };
    }

    /** 路径（或它的某一级父目录）是不进索引的目录 */
    protected excluded(root: string, p: string): boolean {
        const parts = path.relative(root, p).split(path.sep);
        let parent = root;
        for (const name of parts.slice(0, -1)) {
            if (skipDir(name, parent)) {
                return true;
            }
            parent = path.join(parent, name);
        }
        return false;
    }

    /** 一个变化了的路径：删了就连同子项一起删；是文件就更新；是新目录就只扫这个目录 */
    protected async updateOne(r: RootIndex, p: string): Promise<boolean> {
        const st = await fs.promises.stat(p).catch(() => undefined);
        let changed = false;
        const dropUnder = () => {
            for (const k of [...r.files.keys()]) {
                if (k.startsWith(`${p}/`)) {
                    r.files.delete(k);
                    changed = true;
                }
            }
        };
        if (!st) {
            changed = r.files.delete(p);
            dropUnder();
        } else if (st.isFile()) {
            const kind = indexKind(p);
            const old = r.files.get(p);
            if (kind && (!old || old.size !== st.size || old.mtime !== Math.round(st.mtimeMs))) {
                r.files.set(p, { file: p, kind, size: st.size, mtime: Math.round(st.mtimeMs) });
                changed = true;
            }
        } else if (st.isDirectory() && !skipDir(path.basename(p), path.dirname(p))) {
            const res = await this.walk(r.root, p, 2000);
            const before = new Map([...r.files].filter(([k]) => k.startsWith(`${p}/`)));
            if (!sameFiles(before, res.files)) {
                dropUnder();
                res.files.forEach((v, k) => r.files.set(k, v));
                changed = true;
            }
        }
        return changed;
    }

    protected schedulePersist(r: RootIndex, delay = PERSIST_DELAY_MS): void {
        if (r.persistTimer) {
            clearTimeout(r.persistTimer);
        }
        r.persistTimer = setTimeout(() => {
            r.persistTimer = undefined;
            this.persist(r).catch(e => console.warn(`[workspace-index] could not write ${INDEX_FILE} in ${r.root}: ${e}`));
        }, delay);
    }

    protected async persist(r: RootIndex): Promise<void> {
        if (!fs.existsSync(r.root)) {
            return;
        }
        const file = path.join(r.root, INDEX_FILE);
        const dir = path.dirname(file);
        await fs.promises.mkdir(dir, { recursive: true });
        // 索引是本机的派生数据，不进 git
        const ignore = path.join(dir, '.gitignore');
        const text = await fs.promises.readFile(ignore, 'utf8').catch(() => '');
        const name = path.basename(INDEX_FILE);
        if (!text.split('\n').includes(name)) {
            await fs.promises.writeFile(ignore, text ? `${text.replace(/\n?$/, '\n')}${name}\n`
                : `# LightningPhi IDE: personal state, not part of the project\n${name}\n`);
        }
        const data: IndexJson = {
            version: INDEX_VERSION, root: r.root, scannedAt: r.scannedAt, truncated: r.truncated, dirs: r.dirs,
            files: [...r.files.values()].sort((a, b) => a.file.localeCompare(b.file)).map(f => [path.relative(r.root, f.file), f.kind, f.size, f.mtime]),
        };
        const tmp = `${file}.tmp`;
        await fs.promises.writeFile(tmp, JSON.stringify(data) + '\n');
        await fs.promises.rename(tmp, file);
    }
}

function sameFiles(a: Map<string, IndexedFile>, b: Map<string, IndexedFile>): boolean {
    if (a.size !== b.size) {
        return false;
    }
    for (const [k, v] of a) {
        const w = b.get(k);
        if (!w || w.size !== v.size || w.mtime !== v.mtime || w.kind !== v.kind) {
            return false;
        }
    }
    return true;
}
