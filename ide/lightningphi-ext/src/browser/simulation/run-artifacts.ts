/**
 * 运行目录里的产物：每个环节目录（或写入方自定的结果目录）里的 manifest.json 列出产物
 * （格式见 mlir-accel-dse-v2 docs/mlir/03-layout.md §11.2）。本文件只做纯解析与发现，不依赖 Theia，便于单测。
 */
import { RunFs } from './run-stage-load';

/** manifest.json 里允许的 kind（docs/mlir/03-layout.md §11）；crosstalk 与 spectrum / ber 同为「横轴列 + 每条曲线一列」的 CSV，table 是没有横轴的表格 */
export type ArtifactKind = 'spectrum' | 'eye' | 'ber' | 'crosstalk' | 'gds' | 'table';
const KINDS: ArtifactKind[] = ['spectrum', 'eye', 'ber', 'crosstalk', 'gds', 'table'];

/** table 单表最多渲染的行数（§11.2），超出只显示总行数 */
export const TABLE_MAX_ROWS = 500;

export const SUPPORTED_MANIFEST_SCHEMA = 1;

export interface AxisDef {
    name: string;
    unit?: string;
    /** CSV 里的列名（横轴用） */
    column?: string;
    scale?: 'linear' | 'log';
}

export interface TableColumnDef {
    column: string;
    label: string;
    unit?: string;
}

export interface ArtifactDef {
    id: string;
    kind: ArtifactKind;
    /** 相对运行目录 */
    path: string;
    format: string;
    title: string;
    x?: AxisDef;
    y?: AxisDef;
    series: Array<{ column: string; label: string }>;
    generated?: string;
    /** 仅 gds：图层属性文件（相对运行目录）与外框（µm） */
    lyp?: string;
    bboxUm?: [number, number];
    /** 仅 table：选列 / 排序 / 展示名 / 单位；没有就显示全部列 */
    columns?: TableColumnDef[];
    /** 相对运行目录的 PNG（manifest 里 format 为 png 的产物） */
    image?: string;
}

/** manifest 里读取方没有采用的一项（未知 kind、不安全的 path、重复的 id…），Results 里为它列一行 */
export interface SkippedArtifact {
    id: string;
    title: string;
    reason: string;
}

export interface Manifest {
    schema: number;
    runId: string;
    generated?: string;
    device?: string;
    specName?: string;
    artifacts: ArtifactDef[];
    /** 未知 kind、路径不合法或 id 重复而没有采用的项（读取方不报错，但要让界面可见） */
    skipped: SkippedArtifact[];
}

/** manifest 里的 path 必须是运行目录内的相对路径 */
export function isSafeRelPath(p: unknown): p is string {
    return typeof p === 'string' && p.length > 0 && !p.startsWith('/') && !p.includes('\\') && !/^[A-Za-z]:/.test(p)
        && !p.split('/').some(seg => seg === '..');
}

function str(v: unknown): string | undefined {
    return typeof v === 'string' && v ? v : undefined;
}

function axis(v: unknown): AxisDef | undefined {
    if (!v || typeof v !== 'object') {
        return undefined;
    }
    const a = v as Record<string, unknown>;
    return { name: str(a.name) ?? '', unit: str(a.unit), column: str(a.column), scale: a.scale === 'log' ? 'log' : undefined };
}

function tableColumns(v: unknown): TableColumnDef[] | undefined {
    if (!Array.isArray(v)) {
        return undefined;
    }
    const cols = v.filter((c): c is Record<string, unknown> => !!c && typeof c === 'object' && typeof (c as Record<string, unknown>).column === 'string')
        .map(c => ({ column: c.column as string, label: str(c.label) ?? (c.column as string), unit: str(c.unit) }));
    return cols.length ? cols : undefined;
}

export function parseManifest(text: string): Manifest {
    let raw: unknown;
    try {
        raw = JSON.parse(text);
    } catch (e) {
        throw new Error(`manifest.json is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('manifest.json: top level must be an object');
    }
    const m = raw as Record<string, unknown>;
    if (typeof m.schema !== 'number') {
        throw new Error('manifest.json: missing "schema"');
    }
    if (m.schema > SUPPORTED_MANIFEST_SCHEMA) {
        throw new Error(`manifest.json: schema ${m.schema} is newer than supported ${SUPPORTED_MANIFEST_SCHEMA}`);
    }
    if (!Array.isArray(m.artifacts)) {
        throw new Error('manifest.json: "artifacts" must be an array');
    }
    const artifacts: ArtifactDef[] = [];
    const ids = new Set<string>();
    const skipped: SkippedArtifact[] = [];
    m.artifacts.forEach((item, index) => {
        const a = (item && typeof item === 'object' && !Array.isArray(item) ? item : {}) as Record<string, unknown>;
        const id = str(a.id) ?? str(a.path) ?? `#${index}`;
        const skip = (reason: string) => skipped.push({ id, title: str(a.title) ?? id, reason });
        const kind = KINDS.find(k => k === a.kind);
        if (!kind) {
            return skip(typeof a.kind === 'string' && a.kind ? `unsupported kind "${a.kind}"` : 'missing kind');
        }
        if (!isSafeRelPath(a.path)) {
            return skip(a.path === undefined ? 'missing path' : `unsafe path "${String(a.path)}"`);
        }
        if (a.lyp !== undefined && !isSafeRelPath(a.lyp)) {
            return skip(`unsafe lyp path "${String(a.lyp)}"`);
        }
        if (ids.has(id)) {
            return skip(`duplicate id "${id}"`);
        }
        ids.add(id);
        const columns = kind === 'table' ? tableColumns(a.columns) : undefined;
        const series = Array.isArray(a.series)
            ? a.series.filter((s): s is Record<string, unknown> => !!s && typeof s === 'object' && typeof (s as Record<string, unknown>).column === 'string')
                .map(s => ({ column: s.column as string, label: str(s.label) ?? (s.column as string) }))
            : [];
        const bbox = Array.isArray(a.bbox_um) && a.bbox_um.length === 2 && a.bbox_um.every(n => typeof n === 'number') ? a.bbox_um as [number, number] : undefined;
        const format = str(a.format) ?? '';
        artifacts.push({
            id, kind, path: a.path, format, title: str(a.title) ?? id,
            x: axis(a.x), y: axis(a.y), series, generated: str(a.generated), lyp: str(a.lyp), bboxUm: bbox,
            columns, image: format === 'png' || (!format && a.path.endsWith('.png')) ? a.path : undefined,
        });
    });
    const spec = m.spec && typeof m.spec === 'object' ? m.spec as Record<string, unknown> : undefined;
    return {
        schema: m.schema, runId: str(m.run_id) ?? '', generated: str(m.generated), device: str(m.device), specName: str(spec?.name),
        artifacts, skipped,
    };
}

/** 解析带表头的 CSV（逗号分隔，支持 RFC 4180 的双引号字段）；空行忽略，单元格去掉首尾空白 */
export function parseCsv(text: string): { header: string[]; rows: string[][] } {
    const records: string[][] = [];
    let row: string[] = [];
    let cell = '';
    let quoted = false;
    const src = text.replace(/^\uFEFF/, '');
    const endRecord = () => {
        row.push(cell.trim());
        cell = '';
        if (row.some(c => c !== '')) {
            records.push(row);
        }
        row = [];
    };
    for (let i = 0; i < src.length; i++) {
        const ch = src[i];
        if (quoted) {
            if (ch !== '"') {
                cell += ch;
            } else if (src[i + 1] === '"') {
                cell += '"';
                i++;
            } else {
                quoted = false;
            }
        } else if (ch === '"' && cell.trim() === '') {
            cell = '';
            quoted = true;
        } else if (ch === ',') {
            row.push(cell.trim());
            cell = '';
        } else if (ch === '\n' || ch === '\r') {
            if (ch === '\r' && src[i + 1] === '\n') {
                i++;
            }
            endRecord();
        } else {
            cell += ch;
        }
    }
    endRecord();
    return records.length ? { header: records[0], rows: records.slice(1) } : { header: [], rows: [] };
}

export interface ChartSeries {
    label: string;
    points: Array<[number, number]>;
}

export interface ChartData {
    kind: 'lines' | 'eye';
    xLabel: string;
    yLabel: string;
    yLog: boolean;
    series: ChartSeries[];
}

function axisLabel(a: AxisDef | undefined, fallback: string): string {
    return a?.name ? (a.unit ? `${a.name} (${a.unit})` : a.name) : fallback;
}

function colIndex(header: string[], name: string): number {
    const i = header.indexOf(name);
    if (i < 0) {
        throw new Error(`column "${name}" not found (have: ${header.join(', ') || 'none'})`);
    }
    return i;
}

/** 非有限数的点丢掉（缺值 / NaN） */
function point(x: string | undefined, y: string | undefined): [number, number] | undefined {
    const px = x === undefined || x === '' ? NaN : Number(x);
    const py = y === undefined || y === '' ? NaN : Number(y);
    return Number.isFinite(px) && Number.isFinite(py) ? [px, py] : undefined;
}

/** spectrum / ber / crosstalk：横轴一列 + 每条曲线一列 */
export function buildLineChart(def: ArtifactDef, csvText: string): ChartData {
    const { header, rows } = parseCsv(csvText);
    const xc = colIndex(header, def.x?.column ?? header[0] ?? '');
    const specs = def.series.length ? def.series : header.filter((_, i) => i !== xc).map(c => ({ column: c, label: c }));
    const series = specs.map(s => {
        const yc = colIndex(header, s.column);
        const points = rows.map(r => point(r[xc], r[yc])).filter((p): p is [number, number] => !!p);
        return { label: s.label, points };
    });
    return { kind: 'lines', xLabel: axisLabel(def.x, header[xc]), yLabel: axisLabel(def.y, ''), yLog: def.y?.scale === 'log', series };
}

/** eye：长表 trace,t_ps,v_mv，每条 trace 一个比特窗口，叠在一起画 */
export function buildEyeChart(def: ArtifactDef, csvText: string): ChartData {
    const { header, rows } = parseCsv(csvText);
    const tc = colIndex(header, 'trace');
    const xc = colIndex(header, def.x?.column ?? 't_ps');
    const yc = colIndex(header, def.series[0]?.column ?? 'v_mv');
    const traces = new Map<string, Array<[number, number]>>();
    for (const r of rows) {
        const p = point(r[xc], r[yc]);
        if (p) {
            const key = r[tc];
            const list = traces.get(key);
            list ? list.push(p) : traces.set(key, [p]);
        }
    }
    return {
        kind: 'eye', xLabel: axisLabel(def.x, header[xc]), yLabel: axisLabel(def.y, header[yc]), yLog: false,
        series: [...traces].map(([label, points]) => ({ label, points })),
    };
}

export interface TableData {
    columns: TableColumnDef[];
    /** 至多 TABLE_MAX_ROWS 行，值一律是文本 */
    rows: string[][];
    /** 数据文件里的总行数（rows 被截断时大于 rows.length） */
    total: number;
}

function cellText(v: unknown, where: string): string {
    if (v === null) {
        return 'null';
    }
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        return String(v);
    }
    throw new Error(`json table must be flat: ${where} is ${Array.isArray(v) ? 'an array' : 'an object'}`);
}

/** json：扁平对象数组（列取各元素键的并集，按首次出现的顺序），或扁平对象（key / value 两列） */
function jsonTable(text: string): { header: string[]; rows: string[][] } {
    let raw: unknown;
    try {
        raw = JSON.parse(text);
    } catch (e) {
        throw new Error(`table data is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (Array.isArray(raw)) {
        const header: string[] = [];
        raw.forEach((el, i) => {
            if (!el || typeof el !== 'object' || Array.isArray(el)) {
                throw new Error(`json table must be an array of flat objects: element ${i} is not an object`);
            }
            Object.keys(el).forEach(k => header.includes(k) || header.push(k));
        });
        const rows = raw.map((el, i) => header.map(k => k in el ? cellText((el as Record<string, unknown>)[k], `element ${i} key "${k}"`) : ''));
        return { header, rows };
    }
    if (raw && typeof raw === 'object') {
        return { header: ['key', 'value'], rows: Object.entries(raw).map(([k, v]) => [k, cellText(v, `key "${k}"`)]) };
    }
    throw new Error('json table must be an array of flat objects or a flat object');
}

/** table：csv（有表头）或 json；按 columns 选列排序（列不存在抛错），值不重新格式化，至多 TABLE_MAX_ROWS 行 */
export function buildTable(def: ArtifactDef, text: string): TableData {
    const format = def.format || def.path.slice(def.path.lastIndexOf('.') + 1);
    if (format !== 'csv' && format !== 'json') {
        throw new Error(`unsupported table format "${format}" (csv or json)`);
    }
    const { header, rows } = format === 'json' ? jsonTable(text) : parseCsv(text);
    const columns = def.columns ?? header.map(column => ({ column, label: column }));
    const idx = columns.map(c => colIndex(header, c.column));
    return {
        columns,
        rows: rows.slice(0, TABLE_MAX_ROWS).map(r => idx.map(i => r[i] ?? '')),
        total: rows.length,
    };
}

export function buildChart(def: ArtifactDef, csvText: string): ChartData {
    return def.kind === 'eye' ? buildEyeChart(def, csvText) : buildLineChart(def, csvText);
}

/** 一个 manifest.json 的读取结果：解析成功有 manifest，读不出来有 error（读取方不报错，界面显示原因） */
export interface ManifestRead {
    /** 所在目录（绝对路径）；产物的 path 相对它 */
    dir: string;
    manifest?: Manifest;
    error?: string;
}

/** 读文件的最小接口（与环节读取共用） */
export type ArtifactFs = RunFs;

async function readManifest(fs: ArtifactFs, dir: string): Promise<ManifestRead | undefined> {
    try {
        const text = await fs.readText(`${dir}/manifest.json`);
        return text === undefined ? undefined : { dir, manifest: parseManifest(text) };
    } catch (e) {
        return { dir, error: e instanceof Error ? e.message : String(e) };
    }
}

/** 环节 stage.json 里 kind = pic_spec 的产物（相对环节目录的路径，已过安全检查）；stage.json 缺失 / 读不出来 / 没有这类产物都按没有处理；同一次读还带出 incomplete（配额超限的半截产物） */
export const PIC_SPEC_KIND = 'pic_spec';

async function readStageMeta(fs: ArtifactFs, dir: string): Promise<{ specs: string[]; incomplete: boolean }> {
    try {
        const raw = JSON.parse(await fs.readText(`${dir}/stage.json`) ?? 'null') as { artifacts?: unknown; incomplete?: unknown } | null;
        const specs = (Array.isArray(raw?.artifacts) ? raw!.artifacts as unknown[] : []).flatMap(a => {
            const e = (a && typeof a === 'object' ? a : {}) as { kind?: unknown; path?: unknown };
            return e.kind === PIC_SPEC_KIND && isSafeRelPath(e.path) ? [e.path] : [];
        });
        return { specs: [...new Set(specs)].sort(), incomplete: raw?.incomplete === true };
    } catch {
        return { specs: [], incomplete: false };
    }
}

/**
 * 一次运行（out/runs/<run>）里各环节目录的 manifest.json 与 stage.json 登记的 pic_spec 产物；环节 id = 子目录名，按环节 id 排序，
 * 两样都没有的环节不出现（dse 环节没有 manifest.json，但登记了 dse/pic/*.pic.json，照样出现）
 */
export async function loadRunManifests(fs: ArtifactFs, runDir: string): Promise<Array<ManifestRead & { stage: string; specs: string[]; incomplete?: true }>> {
    const stages = (await fs.listDirs(runDir).catch((): string[] => [])).sort();
    const reads = await Promise.all(stages.map(async stage => {
        const dir = `${runDir}/${stage}`;
        const [r, { specs, incomplete }] = await Promise.all([readManifest(fs, dir), readStageMeta(fs, dir)]);
        return r || specs.length ? { ...(r ?? { dir }), stage, specs, ...incomplete ? { incomplete: true as const } : {} } : undefined;
    }));
    return reads.filter((r): r is ManifestRead & { stage: string; specs: string[]; incomplete?: true } => !!r);
}

/** 不在 out/runs/<run>/ 下的结果位置：器件入库结果 pic/devices/<dev>/result，以及写入方自定的目录（由 SimRunExtension.resultDirs 给出，如链路级、模拟级的结果目录） */
export const DEVICE_RESULT_PARENT = 'pic/devices';

export interface ResultDir extends ManifestRead {
    /** 相对仓库根的路径，同时作为界面里这个「结果目录」的 id */
    id: string;
}

/** 在仓库根下找有 manifest.json 的结果位置；最新的（manifest 的 generated）在前，读不出来的排在后面按路径 */
export async function loadResultDirs(fs: ArtifactFs, root: string, extra: readonly string[] = []): Promise<ResultDir[]> {
    const rels = (await fs.listDirs(`${root}/${DEVICE_RESULT_PARENT}`).catch((): string[] => [])).sort().map(d => `${DEVICE_RESULT_PARENT}/${d}/result`);
    rels.push(...extra);
    const reads = await Promise.all(rels.map(async id => {
        const r = await readManifest(fs, `${root}/${id}`);
        return r && { ...r, id };
    }));
    const stamp = (r: ResultDir) => Date.parse(r.manifest?.generated ?? '') || 0;
    return reads.filter((r): r is ResultDir => !!r).sort((a, b) => stamp(b) - stamp(a) || a.id.localeCompare(b.id));
}

/** layerPropsFor 向上找 manifest.json 的最大层数（<环节>/、<环节>/<子目录>/ 之类，不会更深） */
const LYP_SEARCH_DEPTH = 4;

/**
 * 版图文件（绝对路径）的图层配色：沿目录向上最多 LYP_SEARCH_DEPTH 层，找列出了这个文件的 manifest.json（kind=gds 且带 lyp），
 * 返回 lyp 的绝对路径；lyp 文件不存在、manifest 读不出来（包括旧版 PDS 运行记录这种不是产物索引的 manifest.json）都当没有
 */
export async function layerPropsFor(fs: ArtifactFs, root: string, file: string): Promise<string | undefined> {
    let dir = file.slice(0, file.lastIndexOf('/'));
    for (let depth = 0; depth < LYP_SEARCH_DEPTH && dir.startsWith(`${root}/`); depth++, dir = dir.slice(0, dir.lastIndexOf('/'))) {
        const r = await readManifest(fs, dir).catch((): undefined => undefined);
        const def = r?.manifest?.artifacts.find(a => a.kind === 'gds' && a.lyp && `${dir}/${a.path}` === file);
        if (def?.lyp) {
            const lyp = `${dir}/${def.lyp}`;
            return await fs.mtimeMs(lyp).catch((): undefined => undefined) !== undefined ? lyp : undefined;
        }
    }
    return undefined;
}

/** PNG 产物读成 data URL 给 <img> 用 */
export function toBase64(bytes: Uint8Array): string {
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
        bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin);
}
