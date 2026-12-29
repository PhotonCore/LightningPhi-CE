/**
 * Home 视图的流程图：节点只留图标和名字；起止点是 Start / End 胶囊；图上方标题；按步自动播放（HomeFlow），
 * 说明文字由 Home 页的说明区显示。界面文字英文；窗口 resize 改由 widget 在尺寸变化时调用 HomeFlow.relayout；定时器在 suspend / dispose 里停掉。
 *
 * 流程图按“已登记的视图”生成：这里只有基础模块（BASE_MODULES）；别的装配模块经 HomeFlowContribution 补模块、改文字，
 * buildFlow 只留有视图登记的模块，连线、列位置、播放顺序都由 `after` / `lane` 推出来，缺一个模块时前后两端自动接上。
 */

import { nls } from '@theia/core/lib/common/nls';

// ---- 图标（webui icons.js，20x20 viewBox，stroke=currentColor） ----
const wrap = (inner: string) => `<svg viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg">${inner}</svg>`;
const S = 'stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"';

export const ICONS: { [name: string]: string } = {
    home: wrap(`<path d="M3 10.5 L10 4 L17 10.5" ${S}/><path d="M5 9.5 V16.5 H15 V9.5" ${S}/><path d="M8 16.5 V12 H12 V16.5" ${S}/>`),
    agent: wrap(`<path d="M10 3 V5.5" ${S}/><circle cx="10" cy="2.3" r="1" fill="currentColor"/><rect x="4" y="5.5" width="12" height="10" rx="3" ${S}/><path d="M4 9 H2.3 M16 9 H17.7" ${S}/><circle cx="7.6" cy="10.3" r="1.15" fill="currentColor"/><circle cx="12.4" cy="10.3" r="1.15" fill="currentColor"/><path d="M7.8 13.2 H12.2" ${S}/>`),
    pds: wrap(`<circle cx="10" cy="10" r="6.8" ${S}/><path d="M3.6 10 Q6.8 5.2 10 10 T16.4 10" ${S}/>`),
    picdown: wrap(`<path d="M10 3.2 L17 7.2 L10 11.2 L3 7.2 Z" ${S}/><path d="M3 11 L10 15 L17 11" ${S}/><path d="M3 14.6 L10 18.6 L17 14.6" ${S}/>`),
    implementation: wrap(`<rect x="3" y="3" width="14" height="14" rx="1.2" ${S}/><path d="M3 8 H7.5 V13 H12.5" ${S}/><circle cx="14" cy="6" r="1" fill="currentColor"/><circle cx="14.5" cy="14.5" r="1" fill="currentColor"/>`),
    simulation: wrap(`<path d="M2.5 10 H5 L6.8 5 L9.2 15 L11.6 7 L13.4 12 L14.6 10 H17.5" ${S}/>`),
    info: wrap(`<circle cx="10" cy="10" r="7" ${S}/><path d="M10 9 V14" ${S}/><circle cx="10" cy="6.3" r="0.9" fill="currentColor"/>`),
    arrow: wrap(`<path d="M3.5 10 H16 M11.5 5.5 L16 10 L11.5 14.5" ${S}/>`),
    person: wrap(`<circle cx="10" cy="7" r="3" ${S}/><path d="M4 17 Q4 11.5 10 11.5 Q16 11.5 16 17" ${S}/>`),
    file: wrap(`<path d="M5.5 3 H12.5 L15.5 6 V17 H5.5 Z" ${S}/><path d="M12.5 3 V6 H15.5" ${S}/>`),
    chevron: wrap(`<path d="M7.5 4.5 L13 10 L7.5 15.5" ${S}/>`),
    play: wrap('<path d="M6 4.2 L16 10 L6 15.8 Z" fill="currentColor" stroke="none" stroke-linejoin="round"/>'),
    pause: wrap('<rect x="5.5" y="4.2" width="3.4" height="11.6" rx="1.4" fill="currentColor"/><rect x="11.1" y="4.2" width="3.4" height="11.6" rx="1.4" fill="currentColor"/>'),
    close: wrap(`<path d="M5.5 5.5 L14.5 14.5 M14.5 5.5 L5.5 14.5" ${S}/>`),
};

// ---- 模块（webui data.js，文字译成英文） ----
export interface FlowModule {
    id: string;
    name: string;
    tag: string;
    category: 'core' | 'orchestrated' | 'thirdparty';
    progress: number;
    activity?: { type: string; label?: string };
    stages: string[];
    outputs: string[];
    /** 自动播放到这一步时，Home 页说明区显示的介绍 */
    intro: string;
    /** 块里名字下面的一行小字（可选），例如 EIC 两步同时覆盖数字和模拟 */
    sub?: string;
    /**
     * 前驱：每一项是一组候选模块 id（按优先级），取其中第一个有视图登记的；整组都没有就不连。
     * 例：[['b', 'a']] 表示接在 b 后面，没有 b 时接在 a 后面；[['x'], ['y']] 表示 x 和 y 都是前驱（汇合）。
     */
    after: string[][];
    /** 所在的行：0 上、1 中、2 下 */
    lane: 0 | 1 | 2;
    /** 块里的图标：和点它会打开的那个侧栏视图的导航栏图标相同（codicon 名） */
    codicon: string;
}

export const BASE_MODULES: FlowModule[] = [
    {
        id: 'agent', name: 'LightningAgent™', tag: nls.localize('lightningflow/home/agentTag', 'Intent understanding · spec generation'), category: 'core', progress: 0, after: [], lane: 1,
        activity: { type: 'chat' },
        stages: [nls.localize('lightningflow/home/stageRequirements', 'Requirements'), nls.localize('lightningflow/home/stageSpecGeneration', 'Spec generation'), nls.localize('lightningflow/home/stageFlowOrchestration', 'Flow orchestration')],
        outputs: [nls.localize('lightningflow/home/agentOutputSpec', 'Specification (system / EIC / PIC architecture)')],
        intro: nls.localize('lightningflow/home/agentIntro', 'Captures requirements and constraints through conversation and turns them into a structured design spec.'),
        codicon: 'comment-discussion',
    },
    {
        id: 'pds', name: 'LightningPDS™', tag: nls.localize('lightningflow/home/pdsTagBase', 'Parametric device layout · gdsfactory'), category: 'core', progress: 0, after: [['agent']], lane: 0,
        activity: { type: 'spin', label: nls.localize('lightningflow/home/pdsActivityBase', 'Generating layout') },
        stages: [nls.localize('lightningflow/home/stageDeviceTemplate', 'Device template'), nls.localize('lightningflow/home/stageDeviceParameters', 'Parameters'), nls.localize('lightningflow/home/stageStructureToGds', 'Structure → GDS')],
        outputs: [nls.localize('lightningflow/home/pdsOutputPic', 'PIC devices and circuits (spec / netlist / layout / device models)')],
        intro: nls.localize('lightningflow/home/pdsIntroBase', 'Parametric device layout from open gdsfactory templates'),
        codicon: 'lf-photonic',
    },
    {
        id: 'picdown', name: nls.localize('lightningflow/home/stagePicDownstream', 'PIC Downstream'), tag: nls.localize('lightningflow/home/picdownTag', 'Layout integration · DRC/LVS · link simulation'), category: 'orchestrated', progress: 0, after: [['pds']], lane: 0,
        activity: { type: 'scan', label: nls.localize('lightningflow/home/picdownActivity', 'Scanning layout') },
        stages: [nls.localize('lightningflow/home/stageLayoutIntegration', 'Layout integration'), nls.localize('lightningflow/home/stageDrcLvs', 'DRC / LVS'), nls.localize('lightningflow/home/stageLinkSimulation', 'Link-level simulation')],
        outputs: [nls.localize('lightningflow/home/picdownOutputLayout', 'PIC sign-off layout'), nls.localize('lightningflow/home/picdownOutputReport', 'Link simulation report (eye / BER / spectrum)')],
        intro: nls.localize('lightningflow/home/picdownIntro', 'Integrates the photonic layout, runs DRC / LVS and link-level simulation up to PIC sign-off.'),
        codicon: 'layers',
    },
    {
        id: 'simulation', name: nls.localize('lightningflow/home/stageEicSimulation', 'EIC Simulation'), tag: nls.localize('lightningflow/home/simulationTag', 'Digital RTL and analog / mixed-signal simulation · regression · waveforms'), category: 'orchestrated', progress: 0, after: [['agent']], lane: 2,
        activity: { type: 'dualpulse', label: nls.localize('lightningflow/home/simulationActivity', 'Simulating') },
        stages: [nls.localize('lightningflow/home/stageTestbenches', 'Testbenches'), nls.localize('lightningflow/home/stageRegression', 'Regression'), nls.localize('lightningflow/home/stageWaveforms', 'Waveforms')],
        outputs: [nls.localize('lightningflow/home/simulationOutputReport', 'Verification report (regression / coverage / waveforms / analog measurements)')],
        intro: nls.localize('lightningflow/home/simulationIntro', 'Verifies the EIC dies: the digital top (compute core and IP) through multi-tier and RTL regression, and the analog front-end through SPICE and mixed-signal simulation; waveforms help debug failures.'),
        codicon: 'pulse',
    },
    {
        id: 'implementation', name: nls.localize('lightningflow/home/stageEicImplementation', 'EIC Implementation'), tag: nls.localize('lightningflow/home/implementationTag', 'Digital synthesis and place-and-route · analog layout · DRC / LVS / PEX · sign-off'), category: 'orchestrated', progress: 0, after: [['simulation']], lane: 2,
        activity: { type: 'bars', label: nls.localize('lightningflow/home/implementationActivity', 'Closing timing') },
        stages: [nls.localize('lightningflow/home/stageLogicSynthesis', 'Logic synthesis'), nls.localize('lightningflow/home/stagePhysicalDesign', 'Physical design'), nls.localize('lightningflow/home/stageTimingClosure', 'Timing closure & sign-off')],
        outputs: [nls.localize('lightningflow/home/implementationOutputLayout', 'Sign-off layout of each EIC die (GDS / netlists / SDC / reports)')],
        intro: nls.localize('lightningflow/home/implementationIntro', 'Implements each EIC die to sign-off: synthesis, place-and-route and timing closure for the digital die; schematic-driven layout with DRC, LVS and parasitic extraction for the analog front-end.'),
        codicon: 'layers',
    },
];

/**
 * 别的装配模块（商业侧）补进流程图的内容：补模块、按 id 改基础模块的文字。
 * 绑定：bind(HomeFlowContribution).toConstantValue(...)，读取在 HomeNavigator.flowGraph()。
 */
export const HomeFlowContribution = Symbol('HomeFlowContribution');
export interface HomeFlowContribution {
    modules?: FlowModule[];
    overrides?: { [id: string]: Partial<FlowModule> };
    /** 流程图上方的副标题（缺省用基础文字） */
    subtitle?: string;
}

export const DEFAULT_SUBTITLE = nls.localize('lightningflow/home/flowSubtitleBase',
    'AI-native design software for converged photonic-electronic chips, covering photonic, digital and analog circuits in one flow, from requirements through to a signed-off layout.');

/** 块的图标类：codicon 名，或 lf- 开头的自定义图标（style/index.css，例如 LightningPDS 的微环谐振器） */
export function moduleIconClass(m: FlowModule): string {
    return m.codicon.startsWith('lf-') ? `codicon lf-icon ${m.codicon}` : `codicon codicon-${m.codicon}`;
}

/** End 胶囊在连线里的名字（key 形如 `<模块>-chip`） */
export const END_ID = 'chip';

export interface FlowEdge {
    from: string;
    to: string;
    key: string;
}

/** 当前装配里的流程图：模块、播放顺序、连线、位置 */
export interface FlowGraph {
    /** 有视图登记的模块（按定义顺序） */
    modules: FlowModule[];
    /** 播放顺序（模块 id） */
    steps: string[];
    /** 模块之间的连线，以及终点模块到 End 的连线 */
    edges: FlowEdge[];
    /** 网格列（1 是 Start，模块从 2 起，End 在最后）；行是 lane + 1 */
    column: { [id: string]: number };
    endColumn: number;
    subtitle: string;
    byId(id: string): FlowModule | undefined;
    /** 走到这一步时，进来的连线 key（光点沿它们跑） */
    incoming(id: string): string[];
}

/**
 * 按已登记的视图生成流程图。`available` 说一个模块有没有视图登记；没有的模块不出现，
 * 它的前驱 / 后继在 `after` 里写了候选时自动接上。`overrides` 按 id 改基础模块的文字。
 */
export function buildFlow(defs: FlowModule[], available: (id: string) => boolean, options: { overrides?: { [id: string]: Partial<FlowModule> }; subtitle?: string } = {}): FlowGraph {
    const overrides = options.overrides ?? {};
    const modules = defs.filter(m => available(m.id)).map(m => ({ ...m, ...(overrides[m.id] ?? {}) }));
    const ids = new Set(modules.map(m => m.id));
    const preds = new Map<string, string[]>();
    for (const m of modules) {
        const ps: string[] = [];
        for (const group of m.after) {
            const hit = group.find(id => ids.has(id));
            if (hit && !ps.includes(hit)) {
                ps.push(hit);
            }
        }
        preds.set(m.id, ps);
    }
    const succs = new Map<string, string[]>(modules.map(m => [m.id, []]));
    for (const m of modules) {
        preds.get(m.id)!.forEach(p => succs.get(p)!.push(m.id));
    }
    // 播放顺序：就绪的里面，优先接着上一步往下走（一支走完再走另一支），否则取行靠上的
    const steps: string[] = [];
    const done = new Set<string>();
    const lane = (id: string) => modules.find(m => m.id === id)!.lane;
    while (steps.length < modules.length) {
        const ready = modules.filter(m => !done.has(m.id) && preds.get(m.id)!.every(p => done.has(p))).map(m => m.id);
        if (!ready.length) {
            break; // 有环：定义错误，剩下的按定义顺序补上
        }
        const last = steps[steps.length - 1];
        const follow = ready.filter(id => preds.get(id)!.includes(last));
        const pick = (follow.length ? follow : ready).slice().sort((x, y) => lane(x) - lane(y))[0];
        steps.push(pick);
        done.add(pick);
    }
    modules.filter(m => !done.has(m.id)).forEach(m => steps.push(m.id));
    const depth = new Map<string, number>();
    for (const id of steps) {
        depth.set(id, Math.max(-1, ...preds.get(id)!.map(p => depth.get(p) ?? 0)) + 1);
    }
    const column: { [id: string]: number } = {};
    steps.forEach(id => column[id] = 2 + depth.get(id)!);
    const endColumn = 2 + Math.max(0, ...depth.values()) + 1;
    const edges: FlowEdge[] = [];
    for (const id of steps) {
        preds.get(id)!.forEach(p => edges.push({ from: p, to: id, key: `${p}-${id}` }));
    }
    steps.filter(id => !succs.get(id)!.length).forEach(id => edges.push({ from: id, to: END_ID, key: `${id}-${END_ID}` }));
    return {
        modules,
        steps,
        edges,
        column,
        endColumn,
        subtitle: options.subtitle ?? DEFAULT_SUBTITLE,
        byId: id => modules.find(m => m.id === id),
        incoming: id => edges.filter(e => e.to === id).map(e => e.key),
    };
}

/** 基础模块加上各装配模块经 HomeFlowContribution 补的内容，按有视图登记的模块生成流程图 */
export function flowGraphOf(contributions: readonly HomeFlowContribution[], available: (id: string) => boolean): FlowGraph {
    const overrides: { [id: string]: Partial<FlowModule> } = {};
    for (const c of contributions) {
        Object.assign(overrides, c.overrides ?? {});
    }
    return buildFlow([...BASE_MODULES, ...contributions.flatMap(c => c.modules ?? [])], available, {
        overrides,
        subtitle: contributions.map(c => c.subtitle).filter((t): t is string => !!t).pop(),
    });
}

// ---- 自动播放：按步高亮，一次一个模块 ----
const ARROW_ID = 'lfFlowArrow';
/** 每一步停留的时间（读完说明）；最后一步多停一会儿再从头循环 */
const STEP_MS = 5000;
const LAST_STEP_EXTRA_MS = 2500;
/** 前进时，从上一步流到这一步的连线上跑一个光点 */
const PULSE_MS = 700;

// LightningAgent 上方的对话气泡：乱码文字循环滚动（webui 原样）
const GLITCH_CHARS = 'ΑΒΓΔΕΖΗΘΙΚΛΞΠΣΤΦΨΩабвгдежзиклмнптфцчшщъыьэюя∆∑∇∞≈≠∴⊕⊗○◇';
function randomGlitch(len: number): string {
    let s = '';
    for (let i = 0; i < len; i++) {
        s += GLITCH_CHARS[Math.floor(Math.random() * GLITCH_CHARS.length)];
    }
    return s;
}
function escapeHtml(s: string): string {
    return s.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]!));
}
const AGENT_CHAT_ROLES = [
    'agent', 'user', 'agent', 'agent', 'user', 'user', 'agent', 'user', 'agent', 'user',
    'user', 'agent', 'agent', 'user', 'agent', 'user', 'agent', 'agent', 'user', 'user',
    'agent', 'user', 'agent', 'user', 'agent', 'agent', 'user', 'agent', 'user', 'user',
];
function chatLineHtml(role: string): string {
    const avatar = `<span class="fa-chat-avatar">${role === 'user' ? ICONS.person : ICONS.agent}</span>`;
    const text = `<span class="fa-chat-text">${escapeHtml(randomGlitch(6 + Math.floor(Math.random() * 8)))}</span>`;
    return `<div class="fa-chat-line role-${role}">${role === 'user' ? text + avatar : avatar + text}</div>`;
}
function chatHistoryHtml(): string {
    const lines = AGENT_CHAT_ROLES.map(chatLineHtml);
    return lines.concat(lines).join('');
}

/** 匀速滚动、随机停顿的关键帧（webui 原样） */
function buildChatScrollKeyframes(): string {
    const pauseCount = 4 + Math.floor(Math.random() * 4);
    const segments = pauseCount + 1;
    const pauseDurations = Array.from({ length: pauseCount }, () => 1.5 + Math.random() * 5);
    const totalPausePct = pauseDurations.reduce((a, b) => a + b, 0);
    const movePerSegment = (100 - totalPausePct) / segments;
    const travelPerSegment = 50 / segments;
    let time = 0;
    let travel = 0;
    const stops = ['0% { transform: translateY(0%); }'];
    for (let i = 0; i < segments; i++) {
        time += movePerSegment;
        travel += travelPerSegment;
        stops.push(`${time.toFixed(2)}% { transform: translateY(-${travel.toFixed(2)}%); }`);
        if (i < pauseCount) {
            time = Math.min(99, time + pauseDurations[i]);
            stops.push(`${time.toFixed(2)}% { transform: translateY(-${travel.toFixed(2)}%); }`);
        }
    }
    stops.push('100% { transform: translateY(-50%); }');
    return `@keyframes faChatScroll { ${stops.join(' ')} }`;
}

let chatScrollStyleEl: HTMLStyleElement | undefined;
function refreshChatScrollKeyframes(): void {
    if (!chatScrollStyleEl) {
        chatScrollStyleEl = document.createElement('style');
        document.head.appendChild(chatScrollStyleEl);
    }
    chatScrollStyleEl.textContent = buildChatScrollKeyframes();
}

const ACTIVITY_ICONS: { [type: string]: string } = {
    dots: '<span class="fa-dots"><i></i><i></i><i></i></span>',
    spin: '<span class="fa-spin"></span>',
    scan: '<span class="fa-scan"><i></i></span>',
    terminal: '<span class="fa-cursor"></span>',
    bars: '<span class="fa-bars"><i></i><i></i><i></i></span>',
    dualpulse: '<span class="fa-dual"><i></i><i></i></span>',
    conveyor: '<span class="fa-conveyor"><i></i><i></i><i></i></span>',
};

function activityHtml(m: FlowModule): string {
    const a = m.activity;
    if (!a) {
        return '';
    }
    if (a.type === 'chat') {
        return `
      <div class="fn-activity fa-chat">
        <svg class="fa-chat-shape" viewBox="0 0 174 141" width="174" height="141" aria-hidden="true">
          <path d="M20,0 H154 A20,20 0 0 1 174,20 V76 A20,20 0 0 1 154,96 L94,96 C96,114 86,130 68,138 C79,126 83,112 81,96 L20,96 A20,20 0 0 1 0,76 V20 A20,20 0 0 1 20,0 Z"/>
        </svg>
        <div class="fa-chat-body">
          <div class="fa-chat-track">${chatHistoryHtml()}</div>
        </div>
      </div>`;
    }
    return `
    <div class="fn-activity fa-${a.type}">
      <span class="fa-label">${a.label}${ACTIVITY_ICONS[a.type] || ''}</span>
    </div>`;
}

/** 流程图整体（连同块里的文字）等比缩放到舞台大小 */
function fitToStage(container: HTMLElement): number {
    const stage = container.querySelector<HTMLElement>('#homeStage');
    const scaleEl = container.querySelector<HTMLElement>('#homeScale');
    if (!stage || !scaleEl) {
        return 1;
    }
    scaleEl.style.transform = 'none';
    const naturalW = scaleEl.scrollWidth;
    const naturalH = scaleEl.scrollHeight;
    const availW = stage.clientWidth;
    const availH = stage.clientHeight;
    if (!naturalW || !naturalH || !availW || !availH) {
        return 1;
    }
    const scale = Math.min(availW / naturalW, availH / naturalH, 1.3);
    const offsetX = Math.max(0, (availW - naturalW * scale) / 2);
    const offsetY = Math.max(0, (availH - naturalH * scale) / 2);
    scaleEl.style.transform = `translate(${offsetX}px, ${offsetY}px) scale(${scale})`;
    return scale;
}

function svgDefs(): string {
    return `<defs>
    <marker id="${ARROW_ID}" viewBox="0 0 10 10" markerWidth="8" markerHeight="8" refX="7.5" refY="5" orient="auto" markerUnits="userSpaceOnUse">
      <path d="M1,1 L8,5 L1,9" fill="none" stroke="var(--accent-purple-dim)" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
    </marker>
  </defs>`;
}
const pathEl = (d: string) => `<path d="${d}" fill="none" stroke="var(--border-strong)" stroke-width="1.6" marker-end="url(#${ARROW_ID})" class="flow-edge"/>`;
const plainPath = (d: string) => `<path d="${d}" fill="none" stroke="var(--border-strong)" stroke-width="1.6" class="flow-edge"/>`;

export type StepDir = 1 | -1;

/**
 * 流程图和它的自动播放。一次高亮一个模块（graph.steps 的顺序），之前的标为完成；
 * 自动播放到最后一步后停一会儿，自动从头重播。手动上一步 / 下一步不暂停，从那一步接着按原节奏播。
 * Home 页隐藏时 suspend（不跑定时器和动画），显示时 resume，接着当前进度播。
 */
export class HomeFlow {

    step = 0;
    dir: StepDir = 1;
    playing = true;
    protected suspended = false;
    protected timer: number | undefined;
    protected pulseToken = 0;
    protected container: HTMLElement | undefined;

    /** 当前步或播放状态变了（Home 页据此更新说明区和按钮） */
    onChange: (() => void) | undefined;

    constructor(readonly graph: FlowGraph, protected readonly navigate: (id: string) => void) { }

    get stepId(): string {
        return this.graph.steps[this.step];
    }

    get isLast(): boolean {
        return this.step === this.graph.steps.length - 1;
    }

    /** 画出流程图（只在可见时调用：隐藏时量不到尺寸） */
    render(container: HTMLElement): void {
        this.container = container;
        refreshChatScrollKeyframes();
        container.innerHTML = `
    <div class="view view-home">
      <div class="home-title">LightningPhi™ ${escapeHtml(nls.localize('lightningflow/home/flowTitle', 'EPDA Workflow'))}</div>
      <div class="home-subtitle">${escapeHtml(this.graph.subtitle)}</div>
      <div class="home-stage" id="homeStage">
        <div class="home-scale" id="homeScale">
          <div class="flow-wrap" id="flowWrap">
            <svg class="flow-svg" id="flowSvg">${svgDefs()}</svg>
            <div class="flow-grid" id="flowGrid" style="grid-template-columns: max-content repeat(${this.graph.endColumn - 2}, 184px) max-content">
              <div class="flow-origin">
                <div class="flow-cap flow-start" id="flowStart">${escapeHtml(nls.localize('lightningflow/home/start', 'Start'))}</div>
              </div>
              ${this.graph.modules.map(m => nodeHtml(m, this.graph)).join('')}
              <div class="flow-die" style="grid-column: ${this.graph.endColumn}">
                <div class="flow-cap flow-end" title="${escapeHtml(nls.localize('lightningflow/home/endTooltip', 'GDS package delivered'))}">${escapeHtml(nls.localize('lightningflow/home/end', 'End'))}</div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  `;
        container.querySelectorAll<HTMLElement>('.flow-node').forEach(el => {
            el.addEventListener('click', () => this.navigate(el.dataset.id!));
        });
        requestAnimationFrame(() => {
            this.relayout();
            this.apply();
            this.schedule();
        });
    }

    /** 尺寸变了：重新缩放到舞台大小并重画连线 */
    relayout(): void {
        if (this.container) {
            drawConnectors(this.container, this.graph, fitToStage(this.container));
        }
    }

    goto(step: number, dir: StepDir): void {
        this.step = (step + this.graph.steps.length) % this.graph.steps.length;
        this.dir = dir;
        this.apply();
        if (dir > 0) {
            this.pulse(this.graph.incoming(this.stepId));
        }
        this.schedule();
        this.onChange?.();
    }

    /** 手动下一步 / 上一步：不暂停，播放中就从这一步重新计时、接着往下播；两端循环 */
    next(): void {
        this.goto(this.step + 1, 1);
    }

    prev(): void {
        this.goto(this.step - 1, -1);
    }

    play(): void {
        this.playing = true;
        this.schedule();
        this.onChange?.();
    }

    pause(): void {
        this.playing = false;
        window.clearTimeout(this.timer);
        this.onChange?.();
    }

    replay(): void {
        this.playing = true;
        this.goto(0, 1);
    }

    /** Home 页隐藏：停掉定时器和动画，进度不变 */
    suspend(): void {
        this.suspended = true;
        window.clearTimeout(this.timer);
        this.pulseToken++;
        this.setChatRunning(false);
    }

    resume(): void {
        if (this.suspended) {
            this.suspended = false;
            this.setChatRunning(true);
            this.schedule();
        }
    }

    dispose(): void {
        this.suspend();
        this.onChange = undefined;
    }

    protected schedule(): void {
        window.clearTimeout(this.timer);
        if (!this.playing || this.suspended || !this.container) {
            return;
        }
        this.timer = window.setTimeout(() => this.goto(this.step + 1, 1), STEP_MS + (this.isLast ? LAST_STEP_EXTRA_MS : 0));
    }

    /** 当前步高亮、之前的标完成；当前步的活动气泡显示 */
    protected apply(): void {
        const container = this.container;
        if (!container) {
            return;
        }
        this.graph.steps.forEach((id, i) => {
            const node = container.querySelector(`.flow-node[data-id="${id}"]`);
            node?.classList.toggle('demo-live', i === this.step);
            node?.classList.toggle('demo-done', i < this.step);
            node?.querySelector('.fn-activity')?.classList.toggle('show', i === this.step);
        });
        this.pulseToken++;
        this.graph.edges.forEach(({ key }) => updateEdgePulse(container, key, 0, false));
    }

    protected pulse(keys: string[]): void {
        const container = this.container;
        if (!container || !keys.length || this.suspended || matchMedia('(prefers-reduced-motion: reduce)').matches) {
            return;
        }
        const token = ++this.pulseToken;
        const t0 = performance.now();
        const tick = () => {
            if (token !== this.pulseToken) {
                return;
            }
            const frac = clamp01((performance.now() - t0) / PULSE_MS);
            keys.forEach(key => updateEdgePulse(container, key, frac, frac < 1));
            if (frac < 1) {
                requestAnimationFrame(tick);
            }
        };
        requestAnimationFrame(tick);
    }

    protected setChatRunning(running: boolean): void {
        const track = this.container?.querySelector<HTMLElement>('.fa-chat-track');
        if (track) {
            track.style.animationPlayState = running ? 'running' : 'paused';
        }
    }
}

function clamp01(v: number): number {
    return Math.max(0, Math.min(1, v));
}

function updateEdgePulse(container: HTMLElement, key: string, frac: number, isLive: boolean): void {
    const svg = container.querySelector('#flowSvg');
    const pulse = svg?.querySelector<SVGCircleElement>(`#pulse-${key}`);
    if (!svg || !pulse) {
        return;
    }
    if (!isLive) {
        pulse.style.opacity = '0';
        return;
    }
    const route = svg.querySelector<SVGPathElement>(`#route-${key}`);
    if (!route) {
        return;
    }
    const pt = route.getPointAtLength(frac * route.getTotalLength());
    pulse.setAttribute('cx', String(pt.x));
    pulse.setAttribute('cy', String(pt.y));
    pulse.style.opacity = '1';
}

function nodeHtml(m: FlowModule, graph: FlowGraph): string {
    return `
    <div class="flow-node cat-${m.category}" data-id="${m.id}" title="${escapeHtml(m.tag)}" style="grid-row: ${m.lane + 1}; grid-column: ${graph.column[m.id]}">
      ${m.activity?.type === 'chat' ? activityHtml(m) : ''}
      <div class="fn-icon"><span class="${moduleIconClass(m)}"></span></div>
      <div class="fn-name">${m.name.replace(/-/g, '\u2011')}</div>
      ${m.sub ? `<div class="fn-sub">${escapeHtml(m.sub)}</div>` : ''}
      <span class="fn-go">${ICONS.chevron}</span>
    </div>
  `;
}

interface Box {
    left: number;
    right: number;
    top: number;
    bottom: number;
    cy: number;
}

function drawConnectors(container: HTMLElement, graph: FlowGraph, scale = 1): void {
    const wrap = container.querySelector('#flowWrap');
    const svg = container.querySelector('#flowSvg');
    if (!wrap || !svg) {
        return;
    }
    const wrapRect = wrap.getBoundingClientRect();
    // 屏幕坐标是缩放后的，flow-svg 没有 viewBox，要除以缩放比例换回原生坐标
    const rectOf = (sel: string): Box | undefined => {
        const el = container.querySelector(sel);
        if (!el) {
            return undefined;
        }
        const r = el.getBoundingClientRect();
        return {
            left: (r.left - wrapRect.left) / scale,
            right: (r.right - wrapRect.left) / scale,
            top: (r.top - wrapRect.top) / scale,
            bottom: (r.bottom - wrapRect.top) / scale,
            cy: (r.top - wrapRect.top + r.height / 2) / scale,
        };
    };
    const origin = rectOf('.flow-origin .flow-start');
    const boxes = new Map<string, Box>();
    for (const m of graph.modules) {
        const box = rectOf(`.flow-node[data-id="${m.id}"]`);
        if (box) {
            boxes.set(m.id, box);
        }
    }
    const die = rectOf('.flow-die .flow-end');
    if (die) {
        boxes.set(END_ID, die);
    }
    const parts = [svgDefs()];
    const edges = graph.edges.filter(e => boxes.has(e.from) && boxes.has(e.to));
    const outs = (id: string) => edges.filter(e => e.from === id);
    const ins = (id: string) => edges.filter(e => e.to === id);
    // Start → 没有前驱的模块
    const roots = graph.modules.filter(m => !graph.edges.some(e => e.to === m.id));
    if (origin) {
        roots.forEach(m => boxes.has(m.id) && parts.push(pathEl(routeD(origin, boxes.get(m.id)!))));
    }
    // 分出去的和汇进来的画成一根干线加支线；其余直连
    const routes: { [key: string]: string } = {};
    const splitDone = new Set<string>();
    const mergeDone = new Set<string>();
    for (const e of edges) {
        const a = boxes.get(e.from)!;
        const b = boxes.get(e.to)!;
        const fan = outs(e.from);
        const join = ins(e.to);
        if (fan.length > 1) {
            const targets = fan.map(x => boxes.get(x.to)!);
            const branchX = (a.right + Math.min(...targets.map(t => t.left))) / 2;
            if (!splitDone.has(e.from)) {
                splitDone.add(e.from);
                splitOut(a, targets, parts);
            }
            routes[e.key] = branchRouteD(a, branchX, b);
        } else if (join.length > 1) {
            const sources = join.map(x => boxes.get(x.from)!);
            const branchX = (Math.max(...sources.map(x => x.right)) + b.left) / 2;
            if (!mergeDone.has(e.to)) {
                mergeDone.add(e.to);
                mergeIn(sources, b, parts);
            }
            routes[e.key] = branchRouteD(a, branchX, b);
        } else {
            parts.push(pathEl(routeD(a, b)));
            routes[e.key] = routeD(a, b);
        }
    }
    Object.entries(routes).forEach(([key, d]) => parts.push(`<path id="route-${key}" d="${d}" fill="none" stroke="none"/>`));
    Object.keys(routes).forEach(key => parts.push(`<circle id="pulse-${key}" class="edge-pulse" cx="-100" cy="-100" r="3.6" opacity="0"/>`));
    svg.innerHTML = parts.join('');
}

function routeD(a: Box, b: Box): string {
    return `M${a.right},${a.cy} L${b.left},${b.cy}`;
}
function branchRouteD(source: Box, branchX: number, target: Box): string {
    return `M${source.right},${source.cy} L${branchX},${source.cy} L${branchX},${target.cy} L${target.left},${target.cy}`;
}
function splitOut(source: Box, targets: Box[], parts: string[]): void {
    const branchX = (source.right + targets[0].left) / 2;
    parts.push(plainPath(`M${source.right},${source.cy} L${branchX},${source.cy}`));
    const ys = targets.map(t => t.cy);
    parts.push(plainPath(`M${branchX},${Math.min(...ys)} L${branchX},${Math.max(...ys)}`));
    targets.forEach(t => parts.push(pathEl(`M${branchX},${t.cy} L${t.left},${t.cy}`)));
}
function mergeIn(sources: Box[], target: Box, parts: string[]): void {
    const branchX = (Math.max(...sources.map(s => s.right)) + target.left) / 2;
    const ys = sources.map(s => s.cy);
    sources.forEach(s => parts.push(plainPath(`M${s.right},${s.cy} L${branchX},${s.cy}`)));
    parts.push(plainPath(`M${branchX},${Math.min(...ys)} L${branchX},${Math.max(...ys)}`));
    parts.push(pathEl(`M${branchX},${target.cy} L${target.left},${target.cy}`));
}
