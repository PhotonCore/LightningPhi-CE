/**
 * Home 的三个最小示例（数字 / 光学 / 模拟）：环节、缺省参数、产物位置、结果摘要。纯逻辑，不依赖 Theia，前端 ExamplesModel 与单测共用。
 * 产物都在 out/runs/<run>/<环节>/ 下，环节与产物文件名取自流程注册表（scripts/common/flow-stages.json）。
 */
import { FlowStage } from './flow-stages';

export type ExampleId = 'digital' | 'optical' | 'analog';

export interface ExampleDef {
    id: ExampleId;
    /** 注册表里的环节 id */
    stage: string;
    /** 运行 id 里的名字（newRunId 会再整理） */
    runName: string;
    /** 缺省参数（参数名取自环节的 params_schema） */
    params: Record<string, unknown>;
    /** 环节目录下要打开的文件 */
    open: string;
    /** 在哪个视图打开：Schematic / Layout */
    view: 'schematic' | 'layout';
    /** 环节目录下的结果报告（json） */
    report?: string;
    /** 环节目录下的波形文件 */
    waveform?: string;
    /** 生成后在 LightningPDS 里留一个同参数的器件任务（pic/devices/<device>/task.json），PDS 视图才有东西可看 */
    pds?: { device: string; template: string; params: Record<string, number> };
}

export const EXAMPLES: Record<ExampleId, ExampleDef> = {
    digital: { id: 'digital', stage: 'sequencer', runName: 'example-sequencer', params: { channels: 4, stagger_ticks: 4 },
        open: 'export/core.sv', view: 'schematic', report: 'report/report.json', waveform: 'rtl/stagger_seq.vcd' },
    optical: { id: 'optical', stage: 'example_ring', runName: 'example-ring', params: { r_um: 10, g_um: 0.2 },
        open: 'ring.gds', view: 'layout', pds: { device: 'example_ring', template: 'ring_single', params: { radius: 10, gap: 0.2 } } },
    analog: { id: 'analog', stage: 'amplifier', runName: 'example-amplifier', params: { target_gain_db: 14, target_bw_mhz: 10 },
        open: 'amp.cir', view: 'schematic', report: 'report.json' },
};

/** 示例在 PDS 里的器件任务（缺省的参数化任务，格式同 PDS 视图里 + 新建的器件） */
export function pdsTaskOf(def: ExampleDef): Record<string, unknown> | undefined {
    const p = def.pds;
    return p && { schema: 1, device: p.device, method: 'parametric', solver: 'gdsfactory', template: p.template, params: { ...p.params }, objectives: [] };
}

/** 光学示例生成版图之后，按顺序做的验证与仿真环节 */
export const VERIFY_STAGES = ['siepic_drc', 'siepic_verify', 'siepic_netlist', 'siepic_sim'] as const;

/** 环节产物（相对运行目录）：<环节>/<文件> */
export const stageFile = (stage: string, file: string): string => `${stage}/${file}`;

/**
 * 给后一环节的输入参数：它声明的每个输入（inputs[].param）按 kind 在前面环节的产物里找最近的一个文件，
 * 路径相对运行目录。找不到的必填输入列在 missing 里，不替用户猜。
 */
export function chainParams(stage: FlowStage, produced: ReadonlyArray<FlowStage>): { params: Record<string, unknown>; missing: string[] } {
    const params: Record<string, unknown> = {};
    const missing: string[] = [];
    for (const input of stage.inputs) {
        if (!input.param) {
            continue;
        }
        const from = [...produced].reverse().find(s => s.outputs.some(o => o.kind === input.kind));
        const file = from?.outputs.find(o => o.kind === input.kind)?.file;
        if (from && file) {
            params[input.param] = stageFile(from.id, file);
        } else if (input.need === 'required') {
            missing.push(`${input.kind} (${input.param})`);
        }
    }
    return { params, missing };
}

const obj = (v: unknown): Record<string, unknown> | undefined => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
const num = (v: unknown): number | undefined => typeof v === 'number' && Number.isFinite(v) ? v : undefined;

/** 序列发生器 report.json 的摘要：约束判定、通道数与错开 tick 数 */
export function sequencerSummary(report: unknown): { constraintsMet: boolean | undefined; line: string } | undefined {
    const r = obj(report);
    if (!r) {
        return undefined;
    }
    const met = typeof r.constraints_met === 'boolean' ? r.constraints_met : undefined;
    const missing = Array.isArray(r.missing) && r.missing.length ? ` (missing: ${r.missing.join(', ')})` : '';
    const channels = num(r.channels);
    const ticks = num(r.stagger_ticks);
    const config = channels !== undefined && ticks !== undefined ? ` · ${channels} channels, ${ticks} tick stagger` : '';
    return { constraintsMet: met, line: `constraints_met: ${met === undefined ? 'unknown' : met}${missing}${config}` };
}

/** 放大器 report.json 的摘要：判定、直流增益、-3 dB 带宽 */
export function amplifierSummary(report: unknown): { verdict: string; line: string } | undefined {
    const r = obj(report);
    if (!r) {
        return undefined;
    }
    const m = obj(r.metrics) ?? {};
    const verdict = typeof r.verdict === 'string' ? r.verdict : 'unknown';
    const gain = num(m.dc_gain_db);
    const bw = num(m.bw_3db_hz);
    const parts = [`verdict: ${verdict}`, `gain: ${gain === undefined ? 'n/a' : `${gain.toFixed(2)} dB`}`,
        `bandwidth: ${bw === undefined ? 'n/a' : `${(bw / 1e6).toFixed(3)} MHz`}`];
    return { verdict, line: parts.join(' · ') };
}
