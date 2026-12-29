import * as fs from 'fs';
import * as path from 'path';
import { OUT_DIR, SandboxRequest, collectInputs, inPath, inputFile, sandboxRunId } from './analog-sandbox';

/**
 * ngspice 运行（ P2）：在一次性沙箱容器 U 里批处理跑一个 testbench，运行目录和 flow.py 的一样放在 out/runs/<id>/，环节名 spice：
 *   run.json               {kind: "spice", testbench, chip, pdk}
 *   spice/stage.json       status、metrics（.meas 的测量值）、artifacts
 *   spice/ngspice.log      ngspice 输出（.meas 结果在这里）
 *   spice/tb.spice、run.sp testbench 原文和实际跑的 deck
 *   spice/out.raw          write 写的二进制波形；收尾时转成 spice/out.vcd（实数信号），给 Surfer 看
 *   spice/exit             进程退出码（容器里的脚本最后写；被沙箱杀 / 拒绝时由后端写 124 / 125），有它说明跑完了
 *   spice/sandbox.json     沙箱的结果（runs/<沙箱 id>/unit.json 的副本）：退出码、killed_reason、dropped……
 * 收尾是懒的：列运行时发现 exit 有了、stage.json 还是 running，就解析日志、转 VCD、写 stage.json。
 */

export const SPICE_STAGE = 'spice';

export interface RawPlot {
    title: string;
    plotname: string;
    complex: boolean;
    variables: Array<{ name: string; type: string }>;
    /** points[i][v]：实数；复数时取模 */
    points: number[][];
}

/** 读 ngspice / SPICE3 的 raw 文件（Binary 或 Values），多个 plot 依次返回 */
export function readRaw(buf: Buffer): RawPlot[] {
    const plots: RawPlot[] = [];
    let off = 0;
    const readLine = (): string | undefined => {
        if (off >= buf.length) {
            return undefined;
        }
        const nl = buf.indexOf(0x0a, off);
        const end = nl < 0 ? buf.length : nl;
        const line = buf.toString('latin1', off, end).replace(/\r$/, '');
        off = end + 1;
        return line;
    };
    while (off < buf.length) {
        const plot: RawPlot = { title: '', plotname: '', complex: false, variables: [], points: [] };
        let nvars = 0;
        let npoints = 0;
        let mode: 'binary' | 'values' | undefined;
        for (let line = readLine(); line !== undefined; line = readLine()) {
            const m = /^([A-Za-z. ]+):\s*(.*)$/.exec(line);
            if (!m) {
                continue;
            }
            const key = m[1].trim().toLowerCase();
            if (key === 'title') {
                plot.title = m[2];
            } else if (key === 'plotname') {
                plot.plotname = m[2];
            } else if (key === 'flags') {
                plot.complex = /complex/i.test(m[2]);
            } else if (key === 'no. variables') {
                nvars = Number(m[2]);
            } else if (key === 'no. points') {
                npoints = Number(m[2]);
            } else if (key === 'variables') {
                for (let i = 0; i < nvars; i++) {
                    const parts = (readLine() ?? '').trim().split(/\s+/);
                    plot.variables.push({ name: parts[1] ?? `v${i}`, type: parts[2] ?? '' });
                }
            } else if (key === 'binary') {
                mode = 'binary';
                break;
            } else if (key === 'values') {
                mode = 'values';
                break;
            }
        }
        if (!mode || !nvars) {
            break;
        }
        const width = plot.complex ? 2 : 1;
        if (mode === 'binary') {
            for (let p = 0; p < npoints && off + nvars * width * 8 <= buf.length; p++) {
                const row: number[] = [];
                for (let v = 0; v < nvars; v++) {
                    const re = buf.readDoubleLE(off);
                    const im = plot.complex ? buf.readDoubleLE(off + 8) : 0;
                    row.push(plot.complex ? Math.hypot(re, im) : re);
                    off += width * 8;
                }
                plot.points.push(row);
            }
        } else {
            for (let p = 0; p < npoints; p++) {
                const row: number[] = [];
                for (let v = 0; v < nvars; v++) {
                    const text = (readLine() ?? '').trim().split(/\s+/).pop() ?? '0';
                    const [re, im] = text.split(',').map(Number);
                    row.push(plot.complex ? Math.hypot(re, im ?? 0) : re);
                }
                plot.points.push(row);
            }
        }
        plots.push(plot);
    }
    return plots;
}

/**
 * 一个 plot 写成 VCD：每个变量一个 real 信号。瞬态分析按时间（1 fs 一格）；
 * DC / AC 扫描没有时间轴，用扫描点的序号当「时间」（第一个变量是扫描量，也作为信号列出来）
 */
/** VCD 里列出的信号名（按顺序），瞬态分析的时长（秒；扫描分析为 undefined） */
export function vcdSignals(plot: RawPlot): { signals: string[]; span?: number } {
    const isTime = plot.variables[0]?.type === 'time' || plot.variables[0]?.name === 'time';
    const signals = plot.variables.filter((v, i) => !(isTime && i === 0) && !v.name.includes('#')).map(v => vcdName(v.name));
    return { signals, span: isTime ? plot.points[plot.points.length - 1]?.[0] : undefined };
}

export function rawToVcd(plot: RawPlot): string {
    const isTime = plot.variables[0]?.type === 'time' || plot.variables[0]?.name === 'time';
    // 瞬态的 time 就是时间轴，不再列成信号；器件模型的内部节点（名字里带 #）不列
    const cols = plot.variables.map((v, i) => ({ v, i })).filter(({ v, i }) => !(isTime && i === 0) && !v.name.includes('#'));
    const ids = cols.map((_, k) => vcdId(k));
    const lines = [
        `$comment ${plot.title} / ${plot.plotname}${isTime ? '' : ` (x axis: sweep point index of ${plot.variables[0]?.name})`} $end`,
        `$timescale 1fs $end`,
        '$scope module spice $end',
        ...cols.map(({ v }, k) => `$var real 64 ${ids[k]} ${vcdName(v.name)} $end`),
        '$upscope $end',
        '$enddefinitions $end',
    ];
    let last = -1;
    plot.points.forEach((row, p) => {
        let t = isTime ? Math.round(row[0] * 1e15) : p;
        if (t <= last) {
            t = last + 1;
        }
        last = t;
        lines.push(`#${t}`);
        cols.forEach(({ i }, k) => lines.push(`r${Number.isFinite(row[i]) ? row[i] : 0} ${ids[k]}`));
    });
    return lines.join('\n') + '\n';
}

/** 信号名：v(out) → out，i(vdd) → i_vdd，其余不合法的字符换成 _ */
function vcdName(name: string): string {
    const v = /^v\((.+)\)$/i.exec(name);
    const i = /^i\((.+)\)$/i.exec(name);
    const base = v ? v[1] : i ? `i_${i[1]}` : name;
    return base.replace(/[^\w.]/g, '_');
}

function vcdId(i: number): string {
    let s = '';
    let n = i;
    do {
        s += String.fromCharCode(33 + (n % 94));
        n = Math.floor(n / 94);
    } while (n > 0);
    return s;
}

/** ngspice 日志里的 .meas 结果：「name = value」这样的行；算不出来的是「name = failed」，value 为 NaN */
export function parseMeasures(log: string): Array<{ name: string; value: number; text: string }> {
    const out: Array<{ name: string; value: number; text: string }> = [];
    const seen = new Set<string>();
    for (const line of log.split('\n')) {
        const m = /^\s*([A-Za-z_][\w.]*)\s*=\s*(failed|[-+]?\d[\d.]*(?:[eE][-+]?\d+)?)(\s.*)?$/.exec(line);
        if (m && !seen.has(m[1]) && !/^(title|date|plotname|flags|vector|analysis)$/i.test(m[1])) {
            seen.add(m[1]);
            out.push({ name: m[1], value: m[2] === 'failed' ? NaN : Number(m[2]), text: line.trim() });
        }
    }
    return out;
}

/** 沙箱里 ngspice 的墙钟上限（U 的上限是 600 s，调用方只能收紧） */
export const SPICE_WALL_S = 600;

/** 文本里的宿主路径换成容器里的：工作区 → /work/in/，PDK 根 → /pdk/（网表里写死的 PDK 绝对路径和工作区绝对路径照常找得到） */
export function toContainerPaths(text: string, workspaces: string[], pdkRoot: string): string {
    const prefixes: Array<[string, string]> = [...new Set(workspaces)].map(w => [`${w}/`, '/work/in/']);
    prefixes.push([`${pdkRoot}/`, '/pdk/']);
    let out = text;
    for (const [from, to] of prefixes.sort((x, y) => y[0].length - x[0].length)) {
        out = out.split(from).join(to);
    }
    return out;
}

export interface SpiceUnitOptions {
    /** 工作区根（输入的相对路径以它为准，沙箱产物写它的 runs/<沙箱 id>/） */
    root: string;
    /** 放 deck 和 .spiceinit 的目录（工作区里，宿主侧受信地写）；跑完后产物从沙箱拷回这里 */
    dir: string;
    deckName: string;
    pdk?: string;
    pdkRoot: string;
    /** 相对路径的 .include / .lib 从哪里找 */
    sourceDir: string;
    /** 缺省：PDK 的 .spiceinit + sourcepath；给了就原样用（已是容器里的路径） */
    spiceinit?: string;
    /** 额外要进容器的文件（工作区内的绝对路径，如 OpenVAF 编出来的 .osdi） */
    extraInputs?: string[];
    kind: string;
    wallS?: number;
}

/**
 * ngspice 在沙箱里跑的请求：deck 里的宿主路径改写成容器路径（原地改写 dir/<deckName>），输入 = deck、.spiceinit、testbench 所在目录里的普通文件、
 * deck 里按绝对路径引用的工作区文件；PDK 只读挂到 /pdk/<id>（PDK_ROOT=/pdk）。.spiceinit 放进 /work/out 并让 SPICE_USERINIT_DIR 指向它
 * （镜像 / PDK 自带的会盖掉 cwd 里的，sourcepath 就丢了）。容器里的脚本照旧把退出码写进 exit。
 */
export async function spiceUnitRequest(o: SpiceUnitOptions): Promise<SandboxRequest> {
    const ws = await fs.promises.realpath(o.root);
    const real = async (f: string) => fs.promises.realpath(f);
    const relOf = async (f: string): Promise<string> => {
        const r = path.relative(ws, await real(f));
        if (r.startsWith('..') || path.isAbsolute(r)) {
            throw new Error(`${f} is outside the workspace, so the sandbox cannot read it`);
        }
        return r;
    };
    const workspaces = [o.root, ws];
    const deckFile = path.join(o.dir, o.deckName);
    const deck = toContainerPaths(await fs.promises.readFile(deckFile, 'utf8'), workspaces, o.pdkRoot);
    await fs.promises.writeFile(deckFile, deck);
    const sourceRel = await relOf(o.sourceDir);
    const pdkInit = o.pdk ? await fs.promises.readFile(path.join(o.pdkRoot, o.pdk, 'libs.tech', 'ngspice', '.spiceinit'), 'utf8').catch(() => '') : '';
    await fs.promises.writeFile(path.join(o.dir, '.spiceinit'), o.spiceinit ?? `${pdkInit}\nsetcs sourcepath = ( $sourcepath ${inPath(sourceRel)} )\n`);

    const inputs = new Set<string>([await relOf(deckFile), await relOf(path.join(o.dir, '.spiceinit'))]);
    for (const f of await collectInputs(ws, await real(o.sourceDir))) {
        inputs.add(f);
    }
    for (const x of o.extraInputs ?? []) {
        inputs.add(await relOf(x));
    }
    for (const m of deck.matchAll(/\/work\/in\/([^\s"'()=,;<>|&]+)/g)) {
        const rel = m[1];
        if (!rel.split('/').includes('..') && await inputFile(ws, path.join(ws, rel))) {
            inputs.add(rel);
        }
    }
    const q = (x: string) => `'${x.replace(/'/g, `'\\''`)}'`;
    const script = [
        `cd ${OUT_DIR}`,
        `cp ${q(inPath(await relOf(path.join(o.dir, '.spiceinit'))))} .spiceinit`,
        'export SPICE_USERINIT_DIR=' + OUT_DIR,
        `ngspice ${q(inPath(await relOf(deckFile)))} < /dev/null > ngspice.log 2>&1; echo $? > exit`,
    ].join('; ');
    return {
        workspace: ws, runId: sandboxRunId(o.kind, deckFile), inputs: [...inputs], pdks: o.pdk ? [o.pdk] : [],
        argv: ['bash', '-c', script], wallS: o.wallS ?? SPICE_WALL_S, pdkRoot: o.pdkRoot,
        translate: [await relOf(deckFile), await relOf(path.join(o.dir, '.spiceinit'))],
    };
}

/**
 * 准备运行目录并返回沙箱里跑 ngspice 的请求。ngspice 批处理（-b -r）不做 .meas，批处理 + .control 里的 run 又会让 param 类 .meas 失败，
 * 所以用交互模式（stdin 接 /dev/null）跑一个合成的 deck：testbench 原文去掉 .end，接一段 .control（run、write out.raw、quit）。
 * testbench 自带 .control 时原样跑，波形取它写出的 .raw。
 * .spiceinit 用 PDK 的那份（设 sourcepath、加载 OSDI 模型），再把 testbench 所在目录加进 sourcepath，相对的 .include / .lib 照常找得到。
 */
/** sourceDir：相对路径的 .include / .lib 从哪里找，缺省是 testbench 所在目录（原理图测试平台给原理图所在目录） */
export async function prepareSpiceRun(root: string, stageDir: string, testbench: string, pdk: string | undefined, pdkRoot: string, sourceDir = path.dirname(testbench)): Promise<SandboxRequest> {
    await fs.promises.mkdir(stageDir, { recursive: true });
    const tb = await fs.promises.readFile(testbench, 'utf8');
    await fs.promises.writeFile(path.join(stageDir, 'tb.spice'), tb);
    const deck = /^\s*\.control\b/im.test(tb) ? tb
        : `${tb.replace(/^\s*\.end\s*$/gim, '').trimEnd()}\n.control\nset filetype=binary\nrun\nwrite out.raw\nquit\n.endc\n.end\n`;
    await fs.promises.writeFile(path.join(stageDir, 'run.sp'), deck);
    return spiceUnitRequest({ root, dir: stageDir, deckName: 'run.sp', pdk, pdkRoot, sourceDir, kind: 'spice' });
}

/** 跑完了（exit 文件有了）而 stage.json 还没收尾：解析日志、转 VCD、写 stage.json */
export async function finalizeSpiceRun(runDir: string): Promise<void> {
    const dir = path.join(runDir, SPICE_STAGE);
    const stageFile = path.join(dir, 'stage.json');
    const stage = JSON.parse(await fs.promises.readFile(stageFile, 'utf8').catch(() => '{}'));
    if (stage.status && stage.status !== 'running') {
        return;
    }
    const exit = await fs.promises.readFile(path.join(dir, 'exit'), 'utf8').catch(() => undefined);
    if (exit === undefined) {
        return;
    }
    const code = Number(exit.trim());
    const log = await fs.promises.readFile(path.join(dir, 'ngspice.log'), 'utf8').catch(() => '');
    const measures = parseMeasures(log);
    const artifacts: Array<{ path: string; bytes?: number; kind?: string; desc?: string }> = [{ path: 'ngspice.log', kind: 'text' }, { path: 'tb.spice', kind: 'text' }, { path: 'run.sp', kind: 'text' }];
    // 原理图测试平台：xschem 生成的网表和日志
    for (const f of await fs.promises.readdir(path.join(dir, 'netlist')).catch(() => [] as string[])) {
        if (/\.(spice|log)$/.test(f)) {
            artifacts.push({ path: `netlist/${f}`, kind: 'text', desc: f.endsWith('.log') ? 'xschem log' : 'netlist generated by xschem' });
        }
    }
    let error: string | undefined;
    let waveform: { signals: string[]; span?: number } | undefined;
    try {
        const rawName = fs.existsSync(path.join(dir, 'out.raw')) ? 'out.raw'
            : (await fs.promises.readdir(dir)).find(f => f.endsWith('.raw')) ?? 'out.raw';
        const raw = await fs.promises.readFile(path.join(dir, rawName));
        const plots = readRaw(raw);
        const plot = plots[plots.length - 1];
        if (plot) {
            await fs.promises.writeFile(path.join(dir, 'out.vcd'), rawToVcd(plot));
            waveform = vcdSignals(plot);
            artifacts.push({ path: 'out.vcd', kind: 'vcd', desc: `${plot.plotname} (${waveform.signals.length} signals)` }, { path: rawName, kind: 'raw' });
        }
    } catch (e) {
        if (code === 0) {
            error = `no waveform: ${e instanceof Error ? e.message : e}`;
        }
    }
    const errLine = log.split('\n').find(l => /^\s*(error|fatal)/i.test(l));
    const finished = new Date().toISOString();
    const status = code === 0 && !/simulation interrupted|aborted/i.test(log) ? 'ok' : 'failed';
    const next = {
        ...stage, schema: 1, stage: SPICE_STAGE, status, finished,
        elapsed_s: stage.started ? Math.round((Date.parse(finished) - Date.parse(stage.started)) / 100) / 10 : undefined,
        metrics: Object.fromEntries(measures.map(m => [m.name, Number.isFinite(m.value) ? m.value : null])),
        artifacts, waveform, error: status === 'failed' ? (errLine?.trim() ?? `ngspice exited with ${code}`) : error ?? null, log: 'ngspice.log',
    };
    await fs.promises.writeFile(stageFile, JSON.stringify(next, undefined, 1));
}
