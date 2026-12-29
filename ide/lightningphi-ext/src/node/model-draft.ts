import * as fs from 'fs';
import * as path from 'path';
import { DraftParam, DraftPortRole, ModelCompare, ModelDraft, ModelDraftResult } from '../common/sim-run-protocol';
import { Line, readLines } from './spice-schematic';
import { RawPlot, SPICE_STAGE, parseMeasures, rawToVcd, readRaw, spiceUnitRequest, vcdSignals } from './spice-run';
import { OUT_DIR, SandboxOutcome, copyOutputs, inPath, inputFile, removeRun, runSandboxed, sandboxRunId } from './analog-sandbox';

/**
 * 行为模型初稿：从一次跑完的 SPICE 运行（测试平台 + 瞬态波形 + .meas）提取被测电路的
 * 增益、工作点、输出范围、单极点带宽、延时和电源电流，生成 Verilog-A（OpenVAF 能编）、RNM SystemVerilog 和参数 JSON。
 * 模型是「线性增益 + 限幅 + 单极点 + 纯延时」，是写模型的起点，不是签核模型。
 */

const CHECK_WALL_S = 60;
const LN2 = Math.log(2);

// ---------- 网表 ----------

const SUFFIX: Record<string, number> = { t: 1e12, g: 1e9, meg: 1e6, k: 1e3, mil: 25.4e-6, m: 1e-3, u: 1e-6, n: 1e-9, p: 1e-12, f: 1e-15, a: 1e-18 };

/** SPICE 数字：1.5k、50u、100meg、2p …… */
export function spiceNumber(s: string): number | undefined {
    const m = /^([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)(meg|mil|[tgkmunpfa])?/i.exec(s.trim());
    if (!m) {
        return undefined;
    }
    return Number(m[1]) * (m[2] ? SUFFIX[m[2].toLowerCase()] : 1);
}

interface Source {
    name: string;
    kind: 'v' | 'i';
    pos: string;
    neg: string;
    dc?: number;
    /** 时变激励：PULSE / SIN / PWL，参数是数值 */
    fn?: { type: 'pulse' | 'sin' | 'pwl'; args: number[] };
}

interface Deck {
    /** 顶层元件：名字、节点（按位置）、原文 tokens */
    top: Array<{ name: string; tokens: string[] }>;
    subckts: Map<string, { name: string; pins: string[] }>;
    sources: Source[];
    /** .meas / meas 语句（含 .control 里的）引用的电压节点 */
    measured: string[];
}

function parseSource(tokens: string[]): Source | undefined {
    const kind = tokens[0][0].toLowerCase();
    if ((kind !== 'v' && kind !== 'i') || tokens.length < 3) {
        return undefined;
    }
    const src: Source = { name: tokens[0], kind, pos: tokens[1].toLowerCase(), neg: tokens[2].toLowerCase() };
    const rest = tokens.slice(3).join(' ');
    const fn = /\b(pulse|sin|pwl)\s*\(([^)]*)\)/i.exec(rest);
    if (fn) {
        src.fn = { type: fn[1].toLowerCase() as 'pulse' | 'sin' | 'pwl', args: fn[2].split(/[\s,]+/).filter(Boolean).map(a => spiceNumber(a) ?? 0) };
    }
    const dc = /\bdc\s+(\S+)/i.exec(rest) ?? (/^([-+.\d]\S*)/.exec(rest.trim()) && !fn ? /^(\S+)/.exec(rest.trim()) : undefined);
    if (dc) {
        src.dc = spiceNumber(dc[1]);
    }
    return src;
}

function parseDeck(lines: Line[]): Deck {
    const deck: Deck = { top: [], subckts: new Map(), sources: [], measured: [] };
    let inSub = false;
    for (const l of lines) {
        const tokens = l.text.split(/\s+/).filter(Boolean);
        const head = tokens[0]?.toLowerCase() ?? '';
        // 被测量的节点：.meas 和 .control 里的 meas，v(x) 或 v(x,y)
        if (/^\.?meas/.test(head)) {
            for (const m of l.text.matchAll(/v\(\s*([^),\s]+)\s*(?:,\s*([^)\s]+)\s*)?\)/gi)) {
                deck.measured.push(m[1].toLowerCase());
                if (m[2]) {
                    deck.measured.push(m[2].toLowerCase());
                }
            }
            continue;
        }
        if (head === '.subckt') {
            const end = tokens.findIndex((t, i) => i > 1 && (t.includes('=') || /^params:$/i.test(t)));
            deck.subckts.set(tokens[1].toLowerCase(), { name: tokens[1], pins: tokens.slice(2, end < 0 ? undefined : end).map(p => p.toLowerCase()) });
            inSub = true;
            continue;
        }
        if (head === '.ends') {
            inSub = false;
            continue;
        }
        if (inSub || !head || head.startsWith('.') || !/^[a-z]/.test(head)) {
            continue;
        }
        deck.top.push({ name: tokens[0], tokens });
        const s = parseSource(tokens);
        if (s) {
            deck.sources.push(s);
        }
    }
    return deck;
}

const isGround = (n: string) => /^(0|gnd!?|vss|agnd|dgnd|avss|dvss)$/i.test(n);

// ---------- 信号 ----------

/** 激励源在时刻 t 的值 */
function sourceAt(s: Source, t: number): number {
    const a = s.fn?.args ?? [];
    if (s.fn?.type === 'pulse') {
        const [v1 = 0, v2 = 0, td = 0, tr = 1e-12, tf = 1e-12, pw = Infinity, per = Infinity] = a;
        if (t < td) {
            return v1;
        }
        let u = t - td;
        if (Number.isFinite(per) && per > 0) {
            u %= per;
        }
        if (u < tr) {
            return v1 + (v2 - v1) * u / Math.max(tr, 1e-18);
        }
        if (u < tr + pw) {
            return v2;
        }
        if (u < tr + pw + tf) {
            return v2 + (v1 - v2) * (u - tr - pw) / Math.max(tf, 1e-18);
        }
        return v1;
    }
    if (s.fn?.type === 'sin') {
        const [vo = 0, va = 0, freq = 0, td = 0, theta = 0] = a;
        return t < td ? vo : vo + va * Math.exp(-(t - td) * theta) * Math.sin(2 * Math.PI * freq * (t - td));
    }
    if (s.fn?.type === 'pwl') {
        for (let i = 0; i + 3 < a.length; i += 2) {
            if (t >= a[i] && t <= a[i + 2]) {
                return a[i + 1] + (a[i + 3] - a[i + 1]) * (t - a[i]) / Math.max(a[i + 2] - a[i], 1e-18);
            }
        }
        return a.length >= 2 ? (t < a[0] ? a[1] : a[a.length - 1]) : 0;
    }
    return s.dc ?? 0;
}

function vector(plot: RawPlot, name: string): number[] | undefined {
    const i = plot.variables.findIndex(v => v.name.toLowerCase() === name.toLowerCase());
    return i < 0 ? undefined : plot.points.map(p => p[i]);
}

/** 第一次越过 level 的时刻（线性插值），从 from 开始找，方向 dir：1 上穿，-1 下穿 */
function crossing(t: number[], y: number[], level: number, from: number, dir: 1 | -1): number | undefined {
    for (let i = 1; i < t.length; i++) {
        if (t[i] <= from) {
            continue;
        }
        const a = (y[i - 1] - level) * dir;
        const b = (y[i] - level) * dir;
        if (a < 0 && b >= 0) {
            return t[i - 1] + (t[i] - t[i - 1]) * (-a) / (b - a || 1);
        }
    }
    return undefined;
}

const fmt = (v: number) => Number.isFinite(v) ? Number(v.toPrecision(4)).toString() : '0';

/**
 * 模型文件里的实数字面量：总带小数点或指数。OpenVAF 把 44590000000 这样超出 32 位的整数字面量当整数读，会直接崩溃
 */
function realLit(v: number): string {
    if (!Number.isFinite(v)) {
        return '0.0';
    }
    const a = Math.abs(v);
    if (a !== 0 && (a >= 1e6 || a < 1e-3)) {
        return Number(v.toPrecision(4)).toExponential().replace('e+', 'e');
    }
    const t = fmt(v);
    return /[.e]/.test(t) ? t : `${t}.0`;
}

/** [from, to] 上 n 个等距时间点 */
function uniform(t: number[], from: number, to: number, n: number): number[] {
    const a = Math.max(from, t[0]);
    return Array.from({ length: n }, (_, i) => a + (to - a) * i / (n - 1));
}

/** 线性插值到 grid（grid 递增） */
function resample(t: number[], v: number[], grid: number[]): number[] {
    const out: number[] = [];
    let j = 1;
    for (const g of grid) {
        while (j < t.length - 1 && t[j] < g) {
            j++;
        }
        const t0 = t[j - 1], t1 = t[j];
        out.push(t1 > t0 ? v[j - 1] + (v[j] - v[j - 1]) * (g - t0) / (t1 - t0) : v[j]);
    }
    return out;
}

/** 百分位（方波的平台电平用它，不受沿上的过冲尖峰影响） */
function percentile(values: number[], q: number): number {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))];
}

// ---------- 主流程 ----------

interface Port { name: string; role: DraftPortRole; net: string; current?: boolean; differential?: string }

export async function generateModelDraft(root: string, runDir: string, force: boolean): Promise<ModelDraftResult> {
    const run = JSON.parse(await fs.promises.readFile(path.join(runDir, 'run.json'), 'utf8').catch(() => '{}')) as { testbench?: string; schematic?: boolean; netlist?: string; pdk?: string };
    const stageDir = path.join(runDir, SPICE_STAGE);
    const stage = JSON.parse(await fs.promises.readFile(path.join(stageDir, 'stage.json'), 'utf8').catch(() => '{}')) as { status?: string; incomplete?: boolean; metrics?: Record<string, number | null> };
    if (!run.testbench) {
        return { error: 'This run does not record its testbench.' };
    }
    if (stage.incomplete === true) {
        return { error: 'The run was stopped by the disk quota (incomplete); its partial outputs cannot be used to generate a draft.' };
    }
    if (stage.status !== 'ok' && stage.status !== 'done') {
        return { error: 'The run has not finished successfully; generate the draft from a completed run.' };
    }
    const source = path.join(root, run.testbench);
    const deckFile = run.schematic && run.netlist ? path.join(runDir, run.netlist) : fs.existsSync(source) ? source : path.join(stageDir, 'tb.spice');
    const notes: string[] = [];
    const deck = parseDeck(await readLines(deckFile, 0, new Set(), notes, path.dirname(source)));

    // 瞬态波形
    const rawName = fs.existsSync(path.join(stageDir, 'out.raw')) ? 'out.raw' : (await fs.promises.readdir(stageDir)).find(f => f.endsWith('.raw'));
    const plots = rawName ? readRaw(await fs.promises.readFile(path.join(stageDir, rawName))) : [];
    const tran = [...plots].reverse().find(p => /transient/i.test(p.plotname));
    if (!tran) {
        return { error: 'The run has no transient analysis; the draft is extracted from a .tran waveform.' };
    }
    const t = vector(tran, 'time')!;

    // 被测电路：工作区里定义的子电路实例（名字带 dut 的优先），否则整个测试平台顶层
    const instances = deck.top.filter(e => e.name[0].toLowerCase() === 'x').map(e => {
        // CDL 的实例行在节点和子电路名之间可以有一个 /
        const tokens = e.tokens.filter(x => x !== '/');
        const end = tokens.findIndex((x, i) => i > 0 && x.includes('='));
        const body = tokens.slice(1, end < 0 ? undefined : end);
        return { name: e.name, nodes: body.slice(0, -1).map(n => n.toLowerCase()), sub: deck.subckts.get(body[body.length - 1]?.toLowerCase() ?? '') };
    }).filter(x => x.sub && x.sub.pins.length === x.nodes.length);
    const inst = instances.find(x => /dut/i.test(x.name)) ?? instances.sort((a, b) => b.nodes.length - a.nodes.length)[0];

    const stimuli = deck.sources.filter(s => s.fn);
    const stimulusOf = (net: string) => stimuli.find(s => s.pos === net || s.neg === net);
    const supplyOf = (net: string) => deck.sources.find(s => s.kind === 'v' && !s.fn && (s.pos === net || s.neg === net) && s.dc !== undefined);
    let module: string;
    let ports: Port[];
    if (inst) {
        module = inst.sub!.name;
        ports = inst.sub!.pins.map((pin, i) => {
            const net = inst.nodes[i];
            const role: DraftPortRole = isGround(net) || /^(vss|gnd|avss|dvss|vee)$/i.test(pin) ? 'ground'
                : supplyOf(net) || /^(vdd|vcc|avdd|dvdd|vpwr)$/i.test(pin) ? 'supply'
                    : stimulusOf(net) ? 'input'
                        : deck.measured.includes(net) || /^o|out/i.test(pin) ? 'output'
                            : /^(vbias|bias|ibias|vref|en)/i.test(pin) ? 'other' : 'input';
            return { name: pin, role, net };
        });
    } else {
        module = path.basename(run.testbench).replace(/\.(spice|sp|cir|sch)$/i, '').replace(/^tb_?/i, '') || 'dut';
        const inputs = [...new Set(stimuli.map(s => isGround(s.pos) ? s.neg : s.pos).filter(n => !isGround(n)))];
        const supplies = [...new Set(deck.sources.filter(s => s.kind === 'v' && !s.fn && s.dc).map(s => isGround(s.pos) ? s.neg : s.pos).filter(n => !isGround(n) && !inputs.includes(n)))];
        let outputs = [...new Set(deck.measured.filter(n => !isGround(n) && !inputs.includes(n) && !supplies.includes(n)))];
        if (!outputs.length) {
            outputs = [...new Set(deck.top.flatMap(e => e.tokens.slice(1, 3).map(x => x.toLowerCase())))].filter(n => /^out/.test(n));
        }
        ports = [
            ...inputs.map(n => ({ name: n, role: 'input' as const, net: n })),
            ...outputs.map(n => ({ name: n, role: 'output' as const, net: n })),
            // 自动生成的网名（xschem 的 net1 …）当端口名不好读，第一个电源叫 vdd
            ...supplies.map((n, i) => ({ name: /^net\d+$/i.test(n) ? (i ? `vdd${i}` : 'vdd') : n, role: 'supply' as const, net: n })),
            { name: 'vss', role: 'ground', net: '0' },
        ];
        notes.push('No subcircuit instance in the testbench: the whole top level is modelled, ports inferred from the stimulus, supply and measured nodes.');
    }
    // 差分对：同名去掉结尾 p / n
    for (const role of ['input', 'output'] as const) {
        const ps = ports.filter(p => p.role === role);
        for (const p of ps) {
            const m = /^(.*?)(p|n)$/i.exec(p.name);
            const mate = m && ps.find(q => q !== p && q.name.toLowerCase() === `${m[1]}${m[2].toLowerCase() === 'p' ? 'n' : 'p'}`.toLowerCase());
            if (mate && m[2].toLowerCase() === 'p') {
                p.differential = mate.name;
            }
        }
    }
    const inPort = ports.find(p => p.role === 'input');
    const outPort = ports.find(p => p.role === 'output');
    if (!inPort || !outPort) {
        return { error: `Could not tell the input and output of ${module}: ${ports.map(p => `${p.name} (${p.role})`).join(', ') || 'no ports'}. Name the ports (in / out …) or drive the input with a PULSE / SIN source.` };
    }
    const inMate = inPort.differential ? ports.find(p => p.name === inPort.differential) : undefined;
    const outMate = outPort.differential ? ports.find(p => p.name === outPort.differential) : undefined;

    // 输入 x(t)：电压输入取节点电压，电流输入由激励源算（注入节点为正）
    const stim = stimulusOf(inPort.net);
    inPort.current = stim?.kind === 'i';
    const v = (net: string) => isGround(net) ? t.map(() => 0) : vector(tran, `v(${net})`);
    let x: number[] | undefined;
    if (stim?.kind === 'i') {
        const sign = stim.neg === inPort.net ? 1 : -1;
        x = t.map(tt => sign * sourceAt(stim, tt));
    } else {
        const a = v(inPort.net);
        const b = inMate ? v(inMate.net) : undefined;
        x = a && (!inMate || b) ? a.map((q, i) => q - (b ? b[i] : 0)) : stim ? t.map(tt => sourceAt(stim, tt)) : undefined;
    }
    const ya = v(outPort.net);
    const yb = outMate ? v(outMate.net) : undefined;
    if (!x || !ya || (outMate && !yb)) {
        return { error: `The waveform has no data for ${inPort.net} / ${outPort.net}; save these nodes in the testbench.` };
    }
    const y = ya.map((q, i) => q - (yb ? yb[i] : 0));
    const ycm = yb ? ya.map((q, i) => (q + yb[i]) / 2) : undefined;

    const params: DraftParam[] = [];
    const add = (name: string, value: number, unit: string, src: string, extracted = true, note?: string) =>
        params.push({ name, value, unit, source: src, extracted, ...(note ? { note } : {}) });
    const meas = stage.metrics ?? {};
    const measOf = (...names: string[]) => names.map(n => [n, meas[n]] as const).find(([, val]) => typeof val === 'number' && Number.isFinite(val));

    // 稳态窗口：激励开始之后
    const tEnd = t[t.length - 1];
    const tStart = stim?.fn?.type === 'pulse' ? (stim.fn.args[2] ?? 0) : stim?.fn?.type === 'sin' ? Math.max(stim.fn.args[3] ?? 0, tEnd / 3) : tEnd / 3;
    // ngspice 是变步长，沿附近采样点密：统计量都在均匀时间网格上算，否则沿上的过冲权重过大
    const grid = uniform(t, tStart, tEnd, 4000);
    const xu = resample(t, x, grid);
    const yu = resample(t, y, grid);
    // 方波：平台电平取 2 % / 98 % 百分位，沿上的过冲尖峰不算摆幅；正弦取最小 / 最大
    const pulse = stim?.fn?.type === 'pulse';
    const mean = (arr: number[]) => arr.reduce((a, b) => a + b, 0) / arr.length;
    const range = (arr: number[]) => pulse ? [percentile(arr, 0.02), percentile(arr, 0.98)] : [Math.min(...arr), Math.max(...arr)];
    let [xLo, xHi] = range(xu);
    let [yLo, yHi] = range(yu);
    // 方波开始之前的静止段（输入停在 v1）也是一个稳态：把它的电平算进范围。
    // 脉冲串周期短时输出在脉冲之间回不到静止电平，只看激励之后会把没回到的电平当成限幅
    let idleHi = '';
    let idleLo = '';
    if (pulse && tStart > t[0]) {
        const idle = uniform(t, tStart * 0.5, tStart * 0.98, 200);
        const yIdle = mean(resample(t, y, idle));
        const xIdle = mean(resample(t, x, idle));
        const note = ` (the idle level before the first pulse, ${fmt(Math.abs(yIdle) < 1e-9 ? 0 : yIdle)} V)`;
        idleHi = yIdle > yHi ? note : '';
        idleLo = yIdle < yLo ? note : '';
        [yLo, yHi] = [Math.min(yLo, yIdle), Math.max(yHi, yIdle)];
        [xLo, xHi] = [Math.min(xLo, xIdle), Math.max(xHi, xIdle)];
    }
    const xMid = (xLo + xHi) / 2;
    const yMid = (yLo + yHi) / 2;
    // 极性：方波看第一个输入沿之后输出往哪边走（脉冲窄、滞后大时整段的相关性不可靠）；正弦看相关性
    let sign: 1 | -1;
    let tIn = 0;
    if (pulse) {
        const [v1 = 0, v2 = 0, td = 0, tr = 0] = stim!.fn!.args;
        tIn = td + tr / 2;
        const inStep = Math.sign((v2 - v1) * (stim!.kind === 'i' && stim!.neg !== inPort.net ? -1 : 1)) || 1;
        const yPre = y[Math.max(0, t.findIndex(tt => tt >= tIn))];
        const k = t.findIndex((tt, i) => tt > tIn && Math.abs(y[i] - yPre) > 0.3 * (yHi - yLo));
        sign = (k >= 0 && Math.sign(y[k] - yPre) * inStep < 0) ? -1 : 1;
    } else {
        const mx = mean(xu);
        const my = mean(yu);
        sign = xu.reduce((a, xv, i) => a + (xv - mx) * (yu[i] - my), 0) < 0 ? -1 : 1;
    }
    const xUnit = inPort.current ? 'A' : 'V';
    const gainUnit = inPort.current ? 'V/A' : 'V/V';
    const outName = outMate ? `${outPort.name}−${outMate.name}` : outPort.name;
    const inName = inMate ? `${inPort.name}−${inMate.name}` : inPort.name;

    if (xHi - xLo <= 0) {
        return { error: `The input ${inName} does not change in the run; drive it with a PULSE / SIN source.` };
    }
    const measGain = measOf('gain', 'av', 'gain_vv', 'zt', 'transimpedance');
    const measGainDb = measOf('gain_db', 'av_db');
    if (measGain) {
        add('gain', sign * Math.abs(measGain[1]!), gainUnit, `.meas ${measGain[0]} (sign from the waveform)`);
    } else if (measGainDb) {
        add('gain', sign * Math.pow(10, measGainDb[1]! / 20), gainUnit, `.meas ${measGainDb[0]} (sign from the waveform)`);
    } else {
        add('gain', sign * (yHi - yLo) / (xHi - xLo), gainUnit, `waveform: ${pulse ? 'level swing' : 'peak-to-peak'} ${outName} / ${inName}`,
            true, 'Large-signal ratio; if the output limits, the small-signal gain is higher.');
    }
    add('in_mid', xMid, xUnit, `waveform: middle of the ${inName} swing`);
    add('out_mid', yMid, 'V', `waveform: middle of the ${outName} swing`);
    if (ycm) {
        add('out_cm', mean(resample(t, ycm, grid)), 'V', `waveform: mean of (${outPort.name}+${outMate!.name})/2`);
    }

    // 输出范围：方波激励分不清线性区和限幅，按观察到的摆幅；正弦激励看输出是否削顶
    const supplyV = deck.sources.filter(s => s.kind === 'v' && !s.fn && s.dc).map(s => Math.abs(s.dc!)).sort((a, b) => b - a)[0] ?? 1.2;
    const amp = (yHi - yLo) / 2;
    const flat = yu.filter(v => Math.abs(v - yMid) > 0.95 * amp).length / yu.length;
    const limited = stim?.fn?.type !== 'sin' || flat > 0.35;
    if (limited) {
        add('out_max', yHi, 'V', idleHi ? `waveform: ${outName}${idleHi}` : `waveform: ${pulse ? 'high level (98th percentile)' : 'maximum'} of ${outName}`, true, pulse ? 'With a pulse input the observed swing is used as the limit; widen it if the stage is linear.' : undefined);
        add('out_min', yLo, 'V', idleLo ? `waveform: ${outName}${idleLo}` : `waveform: ${pulse ? 'low level (2nd percentile)' : 'minimum'} of ${outName}`);
    } else {
        add('out_max', yb ? supplyV : supplyV, 'V', 'default: supply rail (the output did not limit in this run)', false);
        add('out_min', yb ? -supplyV : 0, 'V', 'default: ground / negative rail (the output did not limit in this run)', false);
    }

    // 单极点和延时：方波看第一个沿，正弦看相位滞后
    let f3db: number | undefined;
    let delay: number | undefined;
    let timingSrc = '';
    if (stim?.fn?.type === 'pulse') {
        const [v1 = 0, v2 = 0] = stim.fn.args;
        const rising = sign * (stim.kind === 'i' && stim.neg !== inPort.net ? -1 : 1) * (v2 - v1) > 0;
        // 起止电平取平台（沿上可能有馈通尖峰）
        const y0 = rising ? yLo : yHi;
        const y1 = rising ? yHi : yLo;
        const dir = rising ? 1 : -1;
        const t10 = crossing(t, y, y0 + 0.1 * (y1 - y0), tIn, dir);
        const t50 = crossing(t, y, y0 + 0.5 * (y1 - y0), tIn, dir);
        const t90 = crossing(t, y, y0 + 0.9 * (y1 - y0), tIn, dir);
        if (t10 !== undefined && t50 !== undefined && t90 !== undefined && t90 > t10) {
            const tau = (t90 - t10) / Math.log(9);
            f3db = 1 / (2 * Math.PI * tau);
            delay = Math.max(0, t50 - tIn - LN2 * tau);
            timingSrc = `waveform: first ${outName} edge after the input edge at ${fmt(tIn * 1e12)} ps`;
        }
    } else if (stim?.fn?.type === 'sin' && stim.fn.args[2]) {
        const f = stim.fn.args[2];
        // 输出过中点和输入过中点的时间差（按符号对齐），换成相位
        const tx = crossing(t, x, xMid, tStart, 1);
        const ty = tx !== undefined ? crossing(t, y, yMid, tx - 0.25 / f, sign > 0 ? 1 : -1) : undefined;
        if (tx !== undefined && ty !== undefined) {
            let lag = (ty - tx) % (1 / f);
            lag = lag < 0 ? lag + 1 / f : lag;
            const phase = 2 * Math.PI * f * lag;
            if (phase > 1e-3 && phase < Math.PI / 2 - 1e-3) {
                f3db = f / Math.tan(phase);
                delay = 0;
                timingSrc = `waveform: ${fmt(phase * 180 / Math.PI)}° phase lag at ${fmt(f / 1e6)} MHz (all of it attributed to one pole)`;
            }
        }
    }
    if (f3db !== undefined) {
        add('f3db', f3db, 'Hz', timingSrc);
        add('delay', delay ?? 0, 's', timingSrc);
    } else {
        add('f3db', 1e9, 'Hz', 'default: not extracted (no clean edge or phase lag in the waveform)', false);
        add('delay', 0, 's', 'default: not extracted', false);
    }

    // 电源电流
    const measI = measOf('idd_avg', 'idd', 'i_vdd', 'isupply');
    const measP = measOf('power', 'pwr', 'p_avg');
    const supplySrc = deck.sources.find(s => s.kind === 'v' && !s.fn && s.dc && ports.some(p => p.role === 'supply' && (p.net === s.pos || p.net === s.neg)));
    if (measI) {
        add('idd', Math.abs(measI[1]!), 'A', `.meas ${measI[0]}`);
    } else if (measP && supplySrc?.dc) {
        add('idd', Math.abs(measP[1]!) / Math.abs(supplySrc.dc), 'A', `.meas ${measP[0]} / ${fmt(Math.abs(supplySrc.dc))} V`);
    } else {
        const iv = supplySrc ? vector(tran, `i(${supplySrc.name})`) : undefined;
        if (iv) {
            add('idd', Math.abs(mean(resample(t, iv, grid))), 'A', `waveform: mean of i(${supplySrc!.name.toLowerCase()})`);
        } else {
            add('idd', 0, 'A', 'default: not extracted (no supply current in the run)', false);
        }
    }
    if (inPort.current) {
        add('rin', 10, 'Ω', 'default: not extracted (input resistance of the current input)', false);
    }
    add('rout', 1, 'Ω', 'default: not extracted (output resistance)', false);

    // 写文件：测试平台所在目录的 models/
    const outDir = path.join(path.dirname(source), 'models');
    const names = { va: `${module}.va`, sv: `${module}.rnm.sv`, json: `${module}.model.json` };
    const files = Object.values(names).map(n => path.join(outDir, n));
    const existing = files.filter(f => fs.existsSync(f));
    if (existing.length && !force) {
        return { exists: existing.map(f => path.relative(root, f)) };
    }
    await fs.promises.mkdir(outDir, { recursive: true });
    const runId = path.basename(runDir);
    const at = new Date().toISOString();
    const draft: ModelDraft = {
        module, dut: inst ? { kind: 'instance', instance: inst.name } : { kind: 'testbench' }, ports, params,
        files: files.map(f => path.relative(root, f)), checks: [], notes, run: runId, at,
    };
    const p = Object.fromEntries(params.map(q => [q.name, q.value]));
    const header = (c: string) => [
        `${c} Behavioral model DRAFT of ${module}, generated by LightningPhi from SPICE run ${runId}`,
        `${c} (testbench ${run.testbench}${run.pdk ? `, PDK ${run.pdk}` : ''}) on ${at}.`,
        `${c} Model: linear gain + output limits + one pole + pure delay, plus the supply current.`,
        `${c} Review every parameter before use; the ones marked "not extracted" are defaults.`,
    ].join('\n');
    // 模型文件只写 ASCII（工具对 UTF-8 的处理不一）
    const ascii = (x: string) => x.replace(/−/g, '-').replace(/Ω/g, 'Ohm').replace(/°/g, ' deg').replace(/–/g, '-').replace(/[^\x00-\x7f]/g, '?');
    const paramDoc = (c: string, q: DraftParam) => ascii(`${c} ${q.unit}; ${q.extracted ? '' : 'NOT EXTRACTED, '}${q.source}${q.note ? `. ${q.note}` : ''}`);

    await fs.promises.writeFile(path.join(outDir, names.va), verilogA(module, ports, params, header('//'), paramDoc));
    await fs.promises.writeFile(path.join(outDir, names.sv), rnm(module, ports, params, p, header('//'), paramDoc));
    await fs.promises.writeFile(path.join(outDir, names.json), JSON.stringify({ schema: 1, ...draft, testbench: run.testbench, pdk: run.pdk }, undefined, 2) + '\n');

    draft.checks = await checks(root, outDir, names.va, names.sv, stageDir);
    await fs.promises.writeFile(path.join(stageDir, 'model-draft.json'), JSON.stringify(draft, undefined, 2) + '\n');
    return { draft };
}

/**
 * OpenVAF 没有 absdelay：纯延时用 n 级相同的 RC 近似。每级都会拖慢边沿，所以
 * 级数按「纯延时 / 上升时间」取（级数越多，同样的延时带来的额外上升时间越少，4–16 级），
 * 再把延时链的上升时间从单极点里扣掉，让总的 10–90 % 上升时间和 50 % 延时都和提取值一致。
 * n 级相同 RC：50 % 延时 ≈ n·τs，10–90 % 上升 ≈ 2.563·√n·τs（正态近似）
 */
export function delayChain(f3db: number, delay: number): { sections: number; tauPole: number; tauSect: number; note?: string } {
    const tau1 = 1 / (2 * Math.PI * f3db);
    const tr = Math.log(9) * tau1;
    if (!(delay > 0)) {
        return { sections: 0, tauPole: tau1, tauSect: 0 };
    }
    const n = Math.min(16, Math.max(4, Math.ceil(Math.pow(2.563 * delay / (0.7 * tr), 2))));
    let chain = delay;
    let tauPole = tau1;
    for (let i = 0; i < 3; i++) {
        const rc = 2.563 * Math.sqrt(n) * chain / n;
        tauPole = Math.sqrt(Math.max(tr * tr - rc * rc, Math.pow(0.3 * tr, 2))) / Math.log(9);
        // 极点变快了，它贡献的 50 % 延时变短，差额补到延时链上
        chain = delay + Math.LN2 * (tau1 - tauPole);
    }
    const rcFinal = 2.563 * Math.sqrt(n) * chain / n;
    return {
        sections: n, tauPole, tauSect: chain / n,
        note: rcFinal > 0.95 * tr ? `the delay is long compared with the rise time: even with ${n} sections the edges come out slower than measured` : undefined,
    };
}

function verilogA(module: string, ports: Port[], params: DraftParam[], header: string, doc: (c: string, q: DraftParam) => string): string {
    const inP = ports.find(q => q.role === 'input')!;
    const outP = ports.find(q => q.role === 'output')!;
    const inN = inP.differential;
    const outN = outP.differential;
    const gnd = ports.find(q => q.role === 'ground')?.name;
    const vdd = ports.find(q => q.role === 'supply')?.name;
    const ref = gnd ?? 'vss_int';
    const names = ports.map(q => q.name);
    const value = (n: string) => params.find(q => q.name === n)?.value ?? 0;
    const chain = delayChain(value('f3db') || 1e9, value('delay'));
    const nodes = Array.from({ length: chain.sections }, (_, k) => `n_d${k + 1}`);
    const last = nodes[nodes.length - 1] ?? 'n_pole';
    const lines = [
        header,
        chain.sections
            ? `// OpenVAF has no absdelay: the pure delay is approximated by ${chain.sections} RC sections (tau_sect each), and the pole is made faster (tau_pole)\n// so that the total 10-90 % rise time and 50 % delay match f3db and delay${chain.note ? `; ${chain.note}` : ''}.`
            : '// No pure delay: the output follows the single pole directly.',
        '',
        '`include "disciplines.vams"',
        '`include "constants.vams"',
        '',
        `module ${module}(${names.join(', ')});`,
        `    inout ${names.join(', ')};`,
        `    electrical ${names.join(', ')};`,
        ...(gnd ? [] : ['    electrical vss_int;']),
        '    electrical n_pole;  // internal node: the single pole',
        ...(nodes.length ? [`    electrical ${nodes.join(', ')};  // internal nodes: the delay sections`] : []),
        '',
        ...params.map(q => `    parameter real ${q.name} = ${realLit(q.value)};  ${doc('//', q)}`),
        `    parameter real tau_pole = ${realLit(chain.tauPole)};  // s; derived from f3db and delay (see above); the model uses this, not f3db`,
        ...(nodes.length ? [`    parameter real tau_sect = ${realLit(chain.tauSect)};  // s; derived from f3db and delay (see above); the model uses this, not delay`] : []),
        '',
        '    real x, y;',
        '',
        '    analog begin',
        inP.current ? `        I(${inP.name}, ${ref}) <+ V(${inP.name}, ${ref}) / rin;  // current input into rin\n        x = V(${inP.name}, ${ref}) / rin - in_mid;`
            : `        x = V(${inP.name}, ${inN ?? ref}) - in_mid;`,
        '        y = out_mid + gain * x;',
        '        y = min(max(y, out_min), out_max);',
        '        // single pole: V(n_pole) follows y with the time constant tau_pole',
        `        I(n_pole, ${ref}) <+ V(n_pole, ${ref}) - y;`,
        `        I(n_pole, ${ref}) <+ ddt(V(n_pole, ${ref})) * tau_pole;`,
        ...nodes.map((n, k) => `        I(${n}, ${ref}) <+ V(${n}, ${ref}) - V(${k ? nodes[k - 1] : 'n_pole'}, ${ref});\n        I(${n}, ${ref}) <+ ddt(V(${n}, ${ref})) * tau_sect;`),
        outN
            ? `        I(${outP.name}, ${ref}) <+ (V(${outP.name}, ${ref}) - (out_cm + V(${last}, ${ref}) / 2)) / rout;\n        I(${outN}, ${ref}) <+ (V(${outN}, ${ref}) - (out_cm - V(${last}, ${ref}) / 2)) / rout;`
            : `        I(${outP.name}, ${ref}) <+ (V(${outP.name}, ${ref}) - V(${last}, ${ref})) / rout;`,
        ...(vdd ? [`        I(${vdd}, ${ref}) <+ idd;  // supply current`] : []),
        '    end',
        'endmodule',
        '',
    ];
    return lines.join('\n');
}

function rnm(module: string, ports: Port[], params: DraftParam[], p: Record<string, number>, header: string, doc: (c: string, q: DraftParam) => string): string {
    const inP = ports.find(q => q.role === 'input')!;
    const outP = ports.find(q => q.role === 'output')!;
    const tau = 1 / (2 * Math.PI * (p.f3db || 1e9));
    const stepPs = Math.max(0.01, Number((tau / 20 * 1e12).toPrecision(2)));
    const up = (n: string) => n.toUpperCase();
    const ioPorts = [
        `    input  var real ${inP.name},${inP.differential ? `  // ${inP.current ? 'A' : 'V'}, differential with ${inP.differential}` : `  // ${inP.current ? 'A (current into the input)' : 'V'}`}`,
        ...(inP.differential ? [`    input  var real ${inP.differential},`] : []),
        outP.differential ? `    output var real ${outP.name},  // V\n    output var real ${outP.differential}` : `    output var real ${outP.name}  // V`,
    ];
    const lines = [
        header,
        '// Real-number model for event-driven / mixed-signal simulation: the output is updated every TSTEP_PS.',
        '// Supplies are not ports; IDD gives the supply current for power estimates.',
        '',
        '`timescale 1ps / 1fs',
        '',
        `module ${module}_rnm #(`,
        ...params.map(q => `    parameter real ${up(q.name)} = ${realLit(q.value)},  ${doc('//', q)}`),
        `    parameter real TSTEP_PS = ${realLit(stepPs)}  // update step (tau / 20)`,
        ') (',
        ...ioPorts,
        ');',
        '    real y_pole;',
        '    real alpha;',
        '',
        '    function automatic real clip(input real v);',
        '        return v > OUT_MAX ? OUT_MAX : v < OUT_MIN ? OUT_MIN : v;',
        '    endfunction',
        '',
        '    initial begin',
        '        y_pole = OUT_MID;',
        '        alpha = 1.0 - $exp(-TSTEP_PS * 1.0e-12 * 2.0 * 3.141592653589793 * F3DB);',
        '    end',
        '',
        '    always begin',
        '        #(TSTEP_PS);',
        `        y_pole = y_pole + alpha * (clip(OUT_MID + GAIN * ((${inP.name}${inP.differential ? ` - ${inP.differential}` : ''}) - IN_MID)) - y_pole);`,
        outP.differential
            ? `        ${outP.name} <= #(DELAY * 1.0e12) OUT_CM + y_pole / 2.0;\n        ${outP.differential} <= #(DELAY * 1.0e12) OUT_CM - y_pole / 2.0;`
            : `        ${outP.name} <= #(DELAY * 1.0e12) y_pole;`,
        '    end',
        'endmodule',
        '',
    ];
    return lines.join('\n');
}

/** 工作区里的文件 → 相对（真实路径）工作区的路径；软链接 / 硬链接 / 工作区外的不收（沙箱会整次拒绝） */
async function workspaceInput(ws: string, file: string): Promise<string> {
    const rel = path.relative(ws, await fs.promises.realpath(file));
    if (rel.startsWith('..') || path.isAbsolute(rel) || !await inputFile(ws, path.join(ws, rel))) {
        throw new Error(`${file} cannot be handed to the sandbox (not a plain file inside the workspace)`);
    }
    return rel;
}

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '').trim().slice(-4000);

/** OpenVAF 编译 Verilog-A、Verilator lint SV：在沙箱（一次性加固容器）里跑，只读到这两个文件 */
async function checks(root: string, outDir: string, va: string, sv: string, stageDir: string): Promise<ModelDraft['checks']> {
    const osdiDir = path.join(stageDir, 'model-draft');
    await fs.promises.mkdir(osdiDir, { recursive: true });
    const ws = await fs.promises.realpath(root);
    const vaIn = await workspaceInput(ws, path.join(outDir, va));
    const svIn = await workspaceInput(ws, path.join(outDir, sv));
    const tools = '/foss/tools/bin';
    const osdi = va.replace(/\.va$/, '.osdi');
    const script = [
        `cd ${OUT_DIR}`,
        `${tools}/openvaf '${inPath(vaIn)}' -o '${osdi}' > openvaf.log 2>&1; echo $? > openvaf.exit`,
        `${tools}/verilator --lint-only --timing -Wall -Wno-DECLFILENAME -Wno-UNUSEDPARAM '${inPath(svIn)}' > verilator.log 2>&1; echo $? > verilator.exit`,
    ].join('; ');
    const run = await runSandboxed({ workspace: ws, runId: sandboxRunId('check', path.join(outDir, va)), inputs: [vaIn, svIn], argv: ['bash', '-c', script], wallS: CHECK_WALL_S }, 'the model checks');
    const read = async (f: string) => fs.promises.readFile(path.join(run.runDir, f), 'utf8').catch(() => undefined);
    const result = async (tool: string, base: string, ok: string): Promise<ModelDraft['checks'][number]> => {
        const code = (await read(`${base}.exit`))?.trim();
        const log = await read(`${base}.log`);
        if (code === undefined) {
            return { tool, ok: false, log: run.status === 'ok' || run.status === 'failed' ? `${tool} did not run (no result)` : run.message };
        }
        return { tool, ok: code === '0', log: stripAnsi(log ?? '') || ok };
    };
    const out = [await result('OpenVAF', 'openvaf', 'compiled'), await result('Verilator lint', 'verilator', 'no warnings')];
    await copyOutputs(run.runDir, osdiDir, [osdi]).catch(() => []);
    await removeRun(run.runDir);
    return out;
}

// ---------- 模型对晶体管级（#30 P2） ----------

const COMPARE_WALL_S = 5 * 60;

/**
 * 把测试平台里的被测电路换成 Verilog-A 模型（OSDI）：子电路实例换成 N 器件；整个顶层当被测电路时，删掉激励源以外的元件，接上一个 N 器件。
 * 自带的 .control 里的分析命令和 meas 改写成 .tran / .meas 卡，结尾接自己的 .control（pre_osdi、run、write model.raw）
 */
function compareDeck(text: string, draft: ModelDraft, osdi: string): string {
    const raw = text.split(/\r?\n/);
    const lines: string[] = [];
    for (const l of raw) {
        if (/^\s*\+/.test(l) && lines.length) {
            lines[lines.length - 1] += ` ${l.replace(/^\s*\+/, '')}`;
        } else {
            lines.push(l);
        }
    }
    const out = [lines[0] ?? '* model comparison'];
    const control: string[] = [];
    let depth = 0;
    let inControl = false;
    const inst = draft.dut.kind === 'instance' ? draft.dut.instance?.toLowerCase() : undefined;
    const card = `N${inst ? inst.slice(1) : 'lf_dut'} ${draft.ports.map(p => p.net).join(' ')} lf_draft_model`;
    for (const l of lines.slice(1)) {
        const t = l.trim();
        const head = t.split(/\s+/)[0]?.toLowerCase() ?? '';
        if (head === '.control') {
            inControl = true;
            continue;
        }
        if (head === '.endc') {
            inControl = false;
            continue;
        }
        if (inControl) {
            control.push(t);
            continue;
        }
        if (head === '.end') {
            continue;
        }
        if (head === '.subckt') {
            depth++;
        } else if (head === '.ends') {
            depth--;
        }
        if (depth === 0 && head && !head.startsWith('.') && !head.startsWith('*') && /^[a-z]/.test(head)) {
            if (inst && head === inst) {
                out.push(`* replaced by the behavioral model: ${t}`, card);
                continue;
            }
            if (!inst && !/^[vi]/.test(head)) {
                out.push(`* part of the circuit under test, replaced by the behavioral model: ${t}`);
                continue;
            }
        }
        out.push(l);
    }
    if (!inst) {
        out.push(card);
    }
    // 自带 .control 的测试平台（xschem 常见）：分析命令和 meas 挪成卡片
    const hasAnalysis = out.some(l => /^\s*\.(tran|ac|dc|op|noise)\b/i.test(l));
    for (const c of control) {
        if (!hasAnalysis && /^(tran|ac|dc|op|noise)\b/i.test(c)) {
            out.push(`.${c}`);
        } else if (/^meas\b/i.test(c)) {
            out.push(`.${c}`);
        }
    }
    out.push(`.model lf_draft_model ${draft.module}`, '.control', `pre_osdi ${osdi}`, 'set filetype=binary', 'run', 'write model.raw', 'quit', '.endc', '.end', '');
    return out.join('\n');
}

export async function compareModel(root: string, runDir: string, pdkRoot: string): Promise<ModelCompare> {
    const stageDir = path.join(runDir, SPICE_STAGE);
    const draft = JSON.parse(await fs.promises.readFile(path.join(stageDir, 'model-draft.json'), 'utf8').catch(() => 'null')) as ModelDraft | null;
    const at = new Date().toISOString();
    if (!draft) {
        return { module: '?', at, signals: [], measures: [], error: 'Generate the model draft first.' };
    }
    const fail = (error: string, log?: string): ModelCompare => ({ module: draft.module, at, signals: [], measures: [], error, log });
    const va = draft.files.map(f => path.join(root, f)).find(f => f.endsWith('.va'));
    if (!va || !fs.existsSync(va)) {
        return fail('The Verilog-A file of the draft is gone; generate the draft again.');
    }
    const run = JSON.parse(await fs.promises.readFile(path.join(runDir, 'run.json'), 'utf8').catch(() => '{}')) as { pdk?: string };
    const dir = path.join(stageDir, 'model-compare');
    await fs.promises.rm(dir, { recursive: true, force: true });
    await fs.promises.mkdir(dir, { recursive: true });
    // 用 models/ 里当前的 .va（用户改过参数也算），重新编 OSDI
    const osdi = path.join(dir, `${draft.module}.osdi`);
    const ws = await fs.promises.realpath(root);
    const fromSandbox = async (r: SandboxOutcome, names?: string[]) => {
        await copyOutputs(r.runDir, dir, names).catch(() => []);
        await removeRun(r.runDir);
    };
    const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
    const vaIn = await workspaceInput(ws, va);
    const vaf = await runSandboxed({
        workspace: ws, runId: sandboxRunId('vaf', va), inputs: [vaIn], wallS: CHECK_WALL_S,
        argv: ['bash', '-c', `cd ${OUT_DIR}; /foss/tools/bin/openvaf ${q(inPath(vaIn))} -o ${q(path.basename(osdi))} > openvaf.log 2>&1; echo $? > openvaf.exit`],
    }, 'OpenVAF');
    const vafLog = await fs.promises.readFile(path.join(vaf.runDir, 'openvaf.log'), 'utf8').catch(() => '');
    const vafCode = (await fs.promises.readFile(path.join(vaf.runDir, 'openvaf.exit'), 'utf8').catch(() => '')).trim();
    await fromSandbox(vaf, [path.basename(osdi)]);
    if (vafCode !== '0' || !fs.existsSync(osdi)) {
        return fail(vaf.status === 'ok' || vaf.status === 'failed' ? 'OpenVAF could not compile the model.' : vaf.message, stripAnsi(vafLog));
    }
    const tb = await fs.promises.readFile(path.join(stageDir, 'tb.spice'), 'utf8').catch(() => undefined);
    if (tb === undefined) {
        return fail('The run has no copy of its testbench (spice/tb.spice).');
    }
    const deck = path.join(dir, 'compare.sp');
    await fs.promises.writeFile(deck, compareDeck(tb, draft, osdi));
    const stageInit = await fs.promises.readFile(path.join(stageDir, '.spiceinit'), 'utf8').catch(() => undefined);
    const runInfo = JSON.parse(await fs.promises.readFile(path.join(runDir, 'run.json'), 'utf8').catch(() => '{}')) as { testbench?: string };
    const sim = await runSandboxed(await spiceUnitRequest({
        root, dir, deckName: 'compare.sp', pdk: run.pdk, pdkRoot, kind: 'compare', wallS: COMPARE_WALL_S, extraInputs: [osdi],
        sourceDir: path.dirname(path.join(root, runInfo.testbench ?? '.')), ...stageInit === undefined ? {} : { spiceinit: stageInit },
    }), 'ngspice');
    await fromSandbox(sim);
    const log = await fs.promises.readFile(path.join(dir, 'ngspice.log'), 'utf8').catch(() => sim.stdout);
    const modelRaw = path.join(dir, 'model.raw');
    if (!fs.existsSync(modelRaw)) {
        return { ...fail(sim.status === 'ok' || sim.status === 'failed' ? 'ngspice did not finish the model simulation; see the log.' : sim.message, log.slice(-4000)), deck };
    }
    const rawName = fs.existsSync(path.join(stageDir, 'out.raw')) ? 'out.raw' : (await fs.promises.readdir(stageDir)).find(f => f.endsWith('.raw'));
    const trPlot = [...readRaw(await fs.promises.readFile(path.join(stageDir, rawName ?? 'out.raw')))].reverse().find(p => /transient/i.test(p.plotname));
    const mdPlot = [...readRaw(await fs.promises.readFile(modelRaw))].reverse().find(p => /transient/i.test(p.plotname));
    if (!trPlot || !mdPlot) {
        return { ...fail('One of the two runs has no transient analysis.'), deck };
    }
    const tT = vector(trPlot, 'time')!;
    const tM = vector(mdPlot, 'time')!;
    const tEnd = Math.min(tT[tT.length - 1], tM[tM.length - 1]);
    const grid = uniform(tT, tEnd * 0.02, tEnd, 4000);
    const node = (plot: RawPlot, net: string) => net === '0' ? plot.points.map(() => 0) : vector(plot, `v(${net})`);
    const signals: ModelCompare['signals'] = [];
    const cols: Array<{ name: string; values: number[] }> = [];
    const inP = draft.ports.find(p => p.role === 'input' && !p.current);
    const inV = inP && node(trPlot, inP.net);
    if (inV) {
        cols.push({ name: `v(${inP!.name})`, values: resample(tT, inV, grid) });
    }
    for (const p of draft.ports.filter(x => x.role === 'output' && !draft.ports.some(y => y.differential === x.name))) {
        const mate = p.differential ? draft.ports.find(x => x.name === p.differential) : undefined;
        const pick = (plot: RawPlot, t: number[]) => {
            const a = node(plot, p.net);
            const b = mate ? node(plot, mate.net) : undefined;
            return a && (!mate || b) ? resample(t, a.map((v, i) => v - (b ? b[i] : 0)), grid) : undefined;
        };
        const tr = pick(trPlot, tT);
        const md = pick(mdPlot, tM);
        if (!tr || !md) {
            continue;
        }
        const name = mate ? `${p.name}-${mate.name}` : p.name;
        const err = tr.map((v, i) => md[i] - v);
        const rms = Math.sqrt(err.reduce((a, e) => a + e * e, 0) / err.length);
        const swing = Math.max(...tr) - Math.min(...tr);
        signals.push({ name, swing, rms, max: Math.max(...err.map(Math.abs)), nrmse: swing > 0 ? rms / swing : NaN });
        cols.push({ name: `v(${name}_transistor)`, values: tr }, { name: `v(${name}_model)`, values: md });
    }
    if (!signals.length) {
        return { ...fail('No output node found in both waveforms.'), deck };
    }
    // 叠加波形：均匀网格上的输入、各输出的晶体管级和模型
    const plot: RawPlot = {
        title: `${draft.module}: behavioral model vs transistor level`, plotname: 'Transient Analysis', complex: false,
        variables: [{ name: 'time', type: 'time' }, ...cols.map(c => ({ name: c.name, type: 'voltage' }))],
        points: grid.map((g, i) => [g, ...cols.map(c => c.values[i])]),
    };
    const vcd = path.join(dir, 'compare.vcd');
    await fs.promises.writeFile(vcd, rawToVcd(plot));
    const { signals: vcdNames, span } = vcdSignals(plot);
    // 同名 .meas：晶体管级取 stage.json，模型取这次的日志
    const stage = JSON.parse(await fs.promises.readFile(path.join(stageDir, 'stage.json'), 'utf8').catch(() => '{}')) as { metrics?: Record<string, number | null> };
    const modelMeas = new Map(parseMeasures(log).map(m => [m.name, Number.isFinite(m.value) ? m.value : null]));
    const measures = Object.entries(stage.metrics ?? {}).map(([name, v]) => ({ name, transistor: typeof v === 'number' ? v : null, model: modelMeas.has(name) ? modelMeas.get(name)! : null }));
    const result: ModelCompare = { module: draft.module, at, signals, measures, waveform: vcd, vcdSignals: vcdNames, span, deck };
    await fs.promises.writeFile(path.join(stageDir, 'model-compare.json'), JSON.stringify(result, undefined, 2) + '\n');
    return result;
}
