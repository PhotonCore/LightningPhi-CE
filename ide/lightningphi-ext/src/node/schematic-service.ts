import { spawn } from './tool-backend/process-runner';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { inject, injectable, optional } from '@theia/core/shared/inversify';
import * as express from '@theia/core/shared/express';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import {
    ELK_WORKER_URL, RtlFile, SchDesign, SchematicResult, SchematicService, SchematicToolStatus, XschemView, isRtlPath, sourceKind,
} from '../common/schematic-protocol';
import { convertYosysJson } from './schematic-convert';
import { WorkspaceIndexServiceImpl } from './workspace-index-service';
import { parseSpiceHierarchy } from './spice-schematic';
import { renderXschem } from './xschem-render';
import { isolationMode } from './tool-backend/mode';
import { platformBackend } from './tool-backend/sandbox-hooks';
import { ToolBackend } from './tool-backend/types';
import { runSlangInUnit } from './slang-tool';
import { YOWASP_INSTALL_HINT, YOWASP_PROBE_TIMEOUT_MS, resolveYowasp } from './yowasp-path';

/** 大设计（十几 MB 的生成核）elaborate 也就几十秒；超过这个就当卡死 */
const TIMEOUT_MS = 5 * 60 * 1000;
const LOG_TAIL = 20000;
const HEADER_EXT = /\.(svh|vh|sv|v|h|inc|pkg)$/i;
/** 自动补缺失模块最多补几轮（每轮补上这一轮报出来的全部） */
const MAX_RESOLVE_ROUNDS = 8;
/** 建模块索引时跳过太大的文件（生成的扁平核可能十几 MB，里面不会定义别人要的模块） */
const MAX_INDEX_BYTES = 8 << 20;

interface FileList {
    files: string[];
    incdirs: string[];
    defines: string[];
    notes: string[];
}

/**
 * RTL 层次框图的后端。前端用的是 DSE 综合同一个 yowasp-yosys（自带 slang）：
 * `read_slang --keep-hierarchy` 保留层次（缺省会展平），`--empty-blackboxes` 把只有端口的 stub 当黑盒，
 * 然后 `write_json`，再转成结构图（schematic-convert.ts）。
 * yowasp 是 WASM，WASI 沙箱只看得见工作目录，所以把源文件按相对结构复制进临时目录再读。
 * 可执行文件的查找顺序见 yowasp-path.ts（LF_YOWASP_YOSYS 覆盖；其次环节 Python 同目录；再是原有的 DSE 缓存环境与 PATH）。
 */
@injectable()
export class SchematicServiceImpl implements SchematicService, BackendApplicationContribution {

    @inject(WorkspaceIndexServiceImpl)
    protected readonly fileIndex!: WorkspaceIndexServiceImpl;

    protected readonly yowasp = resolveYowasp({ env: process.env });

    protected version: Promise<SchematicToolStatus> | undefined;
    protected cache = new Map<string, SchematicResult>();

    /**
     * 启动时清掉上次留下的 elaboration 临时目录：elaborateOnce 在 finally 里会删，但 IDE 进程在 elaboration 途中被结束时来不及，
     * 大设计一次就是几十 MB（16 MB 的 core.sv 加 design.json 约 76 MB），反复重启会把 /tmp 填满。只删一小时以前的，不碰别的进程正在用的
     */
    initialize(): void {
        const tmp = os.tmpdir();
        const cutoff = Date.now() - 60 * 60 * 1000;
        fs.promises.readdir(tmp).then(async names => {
            for (const n of names.filter(x => x.startsWith('lf-schematic-'))) {
                const dir = path.join(tmp, n);
                const st = await fs.promises.stat(dir).catch(() => undefined);
                if (st?.isDirectory() && st.mtimeMs < cutoff) {
                    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
                }
            }
        }).catch(() => undefined);
    }

    configure(app: express.Application): void {
        // elkjs 的 Web Worker 脚本：前端 new ELK({ workerUrl }) 用，同源
        app.get(ELK_WORKER_URL, (_req, res) => {
            res.type('application/javascript').sendFile(require.resolve('elkjs/lib/elk-worker.min.js'));
        });
    }

    toolStatus(): Promise<SchematicToolStatus> {
        if (isolationMode() === 'sandbox') {
            return this.platformStatus();
        }
        if (!this.version) {
            this.version = this.run(['-V'], os.tmpdir(), YOWASP_PROBE_TIMEOUT_MS).then(r => {
                const version = r.out.trim().split('\n').pop();
                return r.code === 0 && version
                    ? { ok: true, path: this.yowasp, version }
                    : { ok: false, path: this.yowasp, message: r.out.trim() || `exit ${r.code}` };
            }, (e: Error) => {
                this.version = undefined;
                return { ok: false, path: this.yowasp, message: `${e.message}. ${YOWASP_INSTALL_HINT}` };
            });
        }
        return this.version;
    }

    /** 注入的工具后端（sandbox 模式 = tools.sock）；没有注入（单测直接 new）时按环境取 */
    @inject(ToolBackend) @optional()
    protected readonly toolBackend?: ToolBackend;

    protected readonly platform = (): ToolBackend => this.toolBackend?.mode === 'sandbox' ? this.toolBackend : platformBackend() ?? this.toolBackend!;

    /** 沙箱模式：slang 在平台的一次性容器里跑（slang-tool.ts）；平台没有 `python` 工具时只能看 SPICE 网表 */
    protected async platformStatus(): Promise<SchematicToolStatus> {
        const ok = await this.platform().tools().then(list => !!list?.some(t => t.name === 'python' && t.available), () => false);
        return ok ? { ok, path: 'platform', version: 'slang (platform)' }
            : { ok, path: '', unsupported: true, message: 'RTL block diagrams are not available right now. SPICE netlists can be viewed.' };
    }

    async listSources(roots: string[]): Promise<RtlFile[]> {
        const files = await this.fileIndex.query(roots, ['rtl', 'spice', 'xschem']);
        // SPICE 运行目录里的 testbench 副本（out/runs/<id>/spice/）不列
        return files.filter(f => !(f.kind === 'spice' && f.file.includes('/out/runs/')))
            .map(f => ({ file: f.file, size: f.size, kind: f.kind as RtlFile['kind'] }));
    }

    async elaborate(file: string, top?: string, searchRoots?: string[]): Promise<SchematicResult> {
        const started = Date.now();
        const fail = (error: string, files: string[] = [], log = '', extra: Partial<SchematicResult> = {}): SchematicResult =>
            ({ error, log, files, elapsedMs: Date.now() - started, ...extra });
        if (path.isAbsolute(file) && sourceKind(file) === 'spice') {
            return this.readSpice(file, started);
        }
        if (!path.isAbsolute(file) || !isRtlPath(file)) {
            return fail('expected an absolute path to a .sv / .v / .f file or a SPICE netlist');
        }
        const tool = await this.toolStatus();
        if (!tool.ok) {
            return fail(tool.unsupported ? tool.message! : `yowasp-yosys is not available: ${tool.message}`);
        }
        let list: FileList;
        try {
            list = file.toLowerCase().endsWith('.f') ? await parseFileList(file) : { files: [file], incdirs: [path.dirname(file)], defines: [], notes: [] };
        } catch (e) {
            return fail(`cannot read ${file}: ${e instanceof Error ? e.message : e}`);
        }
        if (!list.files.length) {
            return fail(`${path.basename(file)} lists no source files`, [], list.notes.join('\n'));
        }
        const stamps = await Promise.all(list.files.map(f => fs.promises.stat(f).then(s => `${f}@${s.mtimeMs}`, () => `${f}@missing`)));
        const missing = stamps.filter(s => s.endsWith('@missing')).map(s => s.slice(0, -'@missing'.length));
        if (missing.length) {
            return fail(`missing source files:\n${missing.join('\n')}`, list.files, list.notes.join('\n'));
        }
        const cacheKey = `${file}\u0000${top ?? ''}\u0000${(searchRoots ?? []).join(',')}\u0000${stamps.join('\u0000')}`;
        const cached = this.cache.get(cacheKey);
        // 自动补进来的文件改了也要重新读：缓存命中时再核对一遍它们的时间戳
        if (cached && await this.stillFresh(cached)) {
            return cached;
        }
        const opened = new Set(list.files);

        // 单个文件往往引用了别的文件里的模块：slang 报 unknown module 时，在工作区里找定义它的文件加进来重试
        const resolved: Array<{ module: string; file: string }> = [];
        const tried = new Set<string>();
        let logs: string[] = [...list.notes];
        for (let round = 0; ; round++) {
            const r = await this.elaborateOnce(list, top);
            logs.push(r.log);
            if (r.fatal) {
                return fail(r.fatal, list.files, logs.join('\n').slice(-LOG_TAIL), { resolved });
            }
            if (r.design) {
                // 缺省顶层优先用打开的文件里的（补进来的文件里可能还有别的顶层）
                const own = (id: string) => opened.has(r.design!.modules[id]?.src?.file ?? '');
                r.design.tops.sort((a, b) => Number(own(b)) - Number(own(a)));
                const result: SchematicResult = {
                    design: r.design, log: logs.join('\n').slice(-LOG_TAIL), files: list.files, tool: tool.version,
                    elapsedMs: Date.now() - started, resolved: resolved.length ? resolved : undefined,
                };
                this.cache.set(cacheKey, result);
                this.cachedAt.set(result, Date.now());
                if (this.cache.size > 8) {
                    this.cache.delete(this.cache.keys().next().value!);
                }
                return result;
            }
            const unknown = unknownNames(r.out).filter(m => !tried.has(m));
            if (!unknown.length || !searchRoots?.length || round >= MAX_RESOLVE_ROUNDS) {
                return fail(r.error ?? 'slang failed', list.files, logs.join('\n').slice(-LOG_TAIL), { resolved });
            }
            const index = await this.moduleIndex(searchRoots);
            const unresolved: string[] = [];
            for (const m of unknown) {
                tried.add(m);
                const where = pickClosest(index.get(m) ?? [], file).filter(f => !list.files.includes(f));
                if (!where.length) {
                    unresolved.push(m);
                    continue;
                }
                list = { ...list, files: [...list.files, where[0]], incdirs: [...new Set([...list.incdirs, path.dirname(where[0])])] };
                resolved.push({ module: m, file: where[0] });
            }
            if (unresolved.length) {
                const what = unresolved.map(m => `'${m}'`).join(', ');
                return fail(`unknown module ${what}: not defined in any .sv / .v file in the workspace. Add a stub with its ports ` +
                    '(it is drawn as a black box), or open a .f file list that includes its source.',
                    list.files, logs.join('\n').slice(-LOG_TAIL), { resolved, unresolved });
            }
            logs.push(`-- pulled in from the workspace: ${resolved.slice(-unknown.length).map(x => `${x.module} <- ${x.file}`).join(', ')}`);
            logs = logs.slice(-6);
        }
    }

    /** SPICE 网表的子电路层级（ P3）：不用 slang，直接解析 */
    protected async readSpice(file: string, started: number): Promise<SchematicResult> {
        try {
            const { design, notes } = await parseSpiceHierarchy(file);
            const files = [...new Set(Object.values(design.modules).map(m => m.src?.file).filter((f): f is string => !!f))];
            if (!design.tops.length) {
                return { error: `${path.basename(file)} has no .subckt definitions and no subcircuit instances: there is no hierarchy to draw. Open it in the editor to read the devices.`,
                    log: notes.join('\n'), files, elapsedMs: Date.now() - started };
            }
            return { design, log: notes.join('\n'), files: files.length ? files : [file], tool: 'SPICE netlist reader', elapsedMs: Date.now() - started };
        } catch (e) {
            return { error: `cannot read ${file}: ${e instanceof Error ? e.message : e}`, log: '', files: [file], elapsedMs: Date.now() - started };
        }
    }

    xschem(file: string, searchRoots: string[], pdkRoot?: string): Promise<XschemView> {
        return renderXschem(file, searchRoots, pdkRoot, this.toolBackend?.mode === 'sandbox' ? this.toolBackend : platformBackend());
    }

    /** 缓存之后，自动补进来的文件都没改过 */
    protected async stillFresh(result: SchematicResult): Promise<boolean> {
        const at = this.cachedAt.get(result) ?? 0;
        const stamps = await Promise.all((result.resolved ?? []).map(r => fs.promises.stat(r.file).then(s => s.mtimeMs, () => Infinity)));
        return stamps.every(t => t <= at);
    }
    protected cachedAt = new WeakMap<SchematicResult, number>();

    /** 跑一次 read_slang + write_json；成功返回结构图，失败返回第一条 error 和完整输出 */
    protected async elaborateOnce(list: FileList, top: string | undefined): Promise<{ design?: SchDesign; error?: string; fatal?: string; out: string; log: string }> {
        const sandbox = isolationMode() === 'sandbox';
        const work = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lf-schematic-'));
        try {
            // 按共同祖先目录保持相对结构复制进工作目录，`include 的相对路径照样能找到
            const base = commonDir([...list.files.map(f => path.dirname(f)), ...list.incdirs]);
            const rel = (p: string) => path.relative(base, p) || '.';
            // Yosys 的命令行对带引号的参数处理不可靠（结尾是带引号的文件名时报 Bad command），所以不加引号，
            // 路径里有空白、引号、分号的直接拒绝
            const bad = [...list.files, ...list.incdirs].map(rel).concat(list.defines, top ? [top] : []).find(a => /[\s"';]/.test(a));
            if (bad) {
                return { fatal: `unsupported character (space, quote or semicolon) in: ${bad}`, out: '', log: '' };
            }
            const back = new Map<string, string>();
            const place = async (src: string) => {
                const r = rel(src);
                back.set(r, src);
                if (sandbox) {
                    return;
                }
                const dst = path.join(work, r);
                await fs.promises.mkdir(path.dirname(dst), { recursive: true });
                await fs.promises.link(src, dst).catch(() => fs.promises.copyFile(src, dst));
            };
            for (const f of list.files) {
                await place(f);
            }
            for (const dir of list.incdirs) {
                const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
                for (const e of entries) {
                    const p = path.join(dir, e.name);
                    if (e.isFile() && HEADER_EXT.test(e.name) && !back.has(rel(p))) {
                        await place(p);
                    }
                }
            }
            const args = [
                '--threads 1', '--keep-hierarchy', '--empty-blackboxes',
                ...(top ? [`--top ${top}`] : []),
                ...list.incdirs.map(d => `-I ${rel(d)}`),
                ...list.defines.map(d => `-D ${d}`),
                ...list.files.map(rel),
            ];
            const read = `read_slang ${args.join(' ')}`;
            const script = `${read}; write_json design.json`;
            // 不加 -q：slang 的诊断（file:line:col: error: ...）走的是普通日志，-q 会把它们一起吞掉
            const r: { code: number; out: string; json?: any } = sandbox
                ? await runSlangInUnit(this.platform(), { workspace: process.env.LF_WORKSPACE || process.env.EPDA_WORKSPACE || base, files: [...back.values()], base, read })
                : await this.run(['-p', script], work, TIMEOUT_MS);
            const log = [`$ ${sandbox ? 'yosys -m slang' : 'yowasp-yosys'} -p '${script}'`, diagnostics(r.out)].join('\n');
            if (r.code !== 0) {
                return { error: firstError(r.out) ?? `slang failed (exit ${r.code})`, out: r.out, log };
            }
            const json = r.json ?? JSON.parse(await fs.promises.readFile(path.join(work, 'design.json'), 'utf8'));
            const design = convertYosysJson(json, f => back.get(path.normalize(f)) ?? back.get(rel(path.resolve(work, f))));
            return { design, out: r.out, log };
        } catch (e) {
            return { fatal: e instanceof Error ? e.message : String(e), out: '', log: '' };
        } finally {
            fs.promises.rm(work, { recursive: true, force: true }).catch(() => undefined);
        }
    }

    /** 工作区里每个模块 / 接口 / 包定义在哪些文件里；按文件时间戳缓存 */
    protected async moduleIndex(roots: string[]): Promise<Map<string, string[]>> {
        const files = (await this.listSources(roots)).filter(f => f.kind === 'rtl' && !f.file.toLowerCase().endsWith('.f') && f.size <= MAX_INDEX_BYTES);
        const out = new Map<string, string[]>();
        for (const f of files) {
            const stat = await fs.promises.stat(f.file).catch(() => undefined);
            if (!stat) {
                continue;
            }
            let entry = this.index.get(f.file);
            if (!entry || entry.mtime !== stat.mtimeMs) {
                const text = await fs.promises.readFile(f.file, 'utf8').catch(() => '');
                const names = [...text.matchAll(/^[ \t]*(?:module|macromodule|interface|package)\s+(?:(?:automatic|static)\s+)?([A-Za-z_]\w*)/gm)].map(m => m[1]);
                entry = { mtime: stat.mtimeMs, names };
                this.index.set(f.file, entry);
            }
            for (const n of entry.names) {
                const list = out.get(n);
                list ? list.push(f.file) : out.set(n, [f.file]);
            }
        }
        return out;
    }
    protected index = new Map<string, { mtime: number; names: string[] }>();

    protected run(args: string[], cwd: string, timeoutMs: number): Promise<{ code: number; out: string }> {
        return new Promise((resolve, reject) => {
            const child = spawn(this.yowasp, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
            let out = '';
            const take = (d: Buffer) => {
                out += d.toString();
                if (out.length > 4 * LOG_TAIL) {
                    out = out.slice(-2 * LOG_TAIL);
                }
            };
            child.stdout.on('data', take);
            child.stderr.on('data', take);
            const timer = setTimeout(() => {
                child.kill('SIGKILL');
                out += `\n(killed after ${timeoutMs / 1000} s)`;
            }, timeoutMs);
            child.on('error', e => {
                clearTimeout(timer);
                reject(e);
            });
            child.on('close', code => {
                clearTimeout(timer);
                resolve({ code: code ?? -1, out });
            });
        });
    }
}

/**
 * EDA 通用的文件列表（.f）：每行一个源文件或选项，`//` 和 `#` 是注释，路径相对 .f 所在目录，支持环境变量。
 * 认 `+incdir+a+b`、`-I dir`、`+define+X=1`、`-D X`、`-v file`、`-f / -F 嵌套列表`；其他选项忽略并记一笔。
 */
async function parseFileList(file: string, depth = 0): Promise<FileList> {
    const out: FileList = { files: [], incdirs: [], defines: [], notes: [] };
    if (depth > 8) {
        out.notes.push(`${file}: nested file lists too deep, ignored`);
        return out;
    }
    const dir = path.dirname(file);
    const text = await fs.promises.readFile(file, 'utf8');
    const tokens = text.split('\n').map(l => l.replace(/\/\/.*$|#.*$/, '')).join(' ')
        .replace(/\$\{?(\w+)\}?/g, (_, v: string) => process.env[v] ?? '')
        .split(/\s+/).filter(Boolean);
    const abs = (p: string) => path.resolve(dir, p);
    for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (t.startsWith('+incdir+')) {
            out.incdirs.push(...t.slice(8).split('+').filter(Boolean).map(abs));
        } else if (t.startsWith('+define+')) {
            out.defines.push(...t.slice(8).split('+').filter(Boolean));
        } else if (t === '-I' || t === '-D' || t === '-v' || t === '-f' || t === '-F' || t === '-y') {
            const v = tokens[++i];
            if (v === undefined) {
                break;
            }
            if (t === '-I') {
                out.incdirs.push(abs(v));
            } else if (t === '-D') {
                out.defines.push(v);
            } else if (t === '-v') {
                out.files.push(abs(v));
            } else if (t === '-y') {
                out.notes.push(`${path.basename(file)}: library directory -y ${v} is not supported, list the files instead`);
            } else {
                const nested = await parseFileList(abs(v), depth + 1);
                out.files.push(...nested.files);
                out.incdirs.push(...nested.incdirs);
                out.defines.push(...nested.defines);
                out.notes.push(...nested.notes);
            }
        } else if (t.startsWith('-I') || t.startsWith('-D')) {
            (t.startsWith('-I') ? out.incdirs : out.defines).push(t.startsWith('-I') ? abs(t.slice(2)) : t.slice(2));
        } else if (t.startsWith('-') || t.startsWith('+')) {
            out.notes.push(`${path.basename(file)}: option ${t} ignored`);
        } else {
            out.files.push(abs(t));
        }
    }
    out.files = [...new Set(out.files)];
    out.incdirs = [...new Set(out.incdirs)];
    return out;
}

/** 一组目录的共同祖先 */
function commonDir(dirs: string[]): string {
    const parts = dirs.map(p => path.resolve(p).split(path.sep));
    const first = parts[0];
    let n = first.length;
    for (const p of parts.slice(1)) {
        let i = 0;
        while (i < n && i < p.length && p[i] === first[i]) {
            i++;
        }
        n = i;
    }
    return first.slice(0, n).join(path.sep) || path.sep;
}

/** slang 诊断里的第一条 error，给界面上一行摘要（全文在日志里） */
function firstError(out: string): string | undefined {
    return out.split('\n').find(l => /\berror\b/i.test(l) && !/^ERROR: Design elaboration failed/.test(l))?.trim()
        ?? out.split('\n').find(l => /^ERROR/.test(l))?.trim();
}

/** slang 报的缺失模块 / 接口 / 包名 */
export function unknownNames(out: string): string[] {
    // slang prints "error:", the yosys read_slang front end (yowasp-yosys) prints "ERROR:"
    return [...new Set([...out.matchAll(/error: unknown (?:module|interface|class or package|package) '([A-Za-z_]\w*)'/gi)].map(m => m[1]))];
}

/** 同名定义有好几个时，挑和打开的文件路径最接近的 */
function pickClosest(files: string[], near: string): string[] {
    const common = (a: string) => {
        const x = a.split(path.sep), y = near.split(path.sep);
        let i = 0;
        while (i < x.length && i < y.length && x[i] === y[i]) {
            i++;
        }
        return i;
    };
    return [...files].sort((a, b) => common(b) - common(a) || a.length - b.length);
}

/** 日志里只留诊断和摘要，去掉 Yosys 的横幅和逐条命令回显 */
function diagnostics(out: string): string {
    const lines = out.split('\n').filter(l => /error|warning|note:|^\S+:\d+:\d+:|Build |ERROR|^\s+\^|^\s{2,}\S/i.test(l) && !/^\s*\|/.test(l));
    return lines.length ? lines.join('\n') : out.split('\n').slice(-20).join('\n');
}
