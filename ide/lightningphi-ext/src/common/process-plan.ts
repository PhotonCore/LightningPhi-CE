/**
 * 需求表的“工艺选择”段 process_plan 与确认后写 chips.json 的纯函数（设计稿 pdk-selection-and-siepic.md §2.2 / §3）。
 *  - Agent 经 process_propose 只能写 status=proposed 的行；PDK 必须在能力表里且已装；可行性结论与能力表对得上。
 *  - 用户在需求表点“确认” → 后端 process_commit（node/process-service.ts）按本文件的 commitProcess 原子改 chips.json。模型没有写 chips.json 的路径。
 * 纯函数，前后端共用，不依赖 Theia、不做文件 IO。
 */

import { ChipKind, ParseChipsOptions, parseChips } from './chips';
import { PdkCapability } from './pdk-capabilities';
import { processDigest } from './process-digest';
import { DEFAULT_REQUIRED_DEVICES, HybridPlan, deviceLabel, planHybrid } from './hybrid';

export const PDK_LIST_FUNCTION_ID = 'lightningagent_pdkList';
export const PROCESS_PROPOSE_FUNCTION_ID = 'lightningagent_processPropose';

export type FeasibilityResult = 'pass' | 'gap' | 'violated' | 'unknown';
export const FEASIBILITY_RESULTS: readonly FeasibilityResult[] = ['pass', 'gap', 'violated', 'unknown'];

export interface ProcessBasis { need: string; value: string | number | boolean | null }

export interface ProcessFeasibility {
    check: string;
    need?: string;
    result: FeasibilityResult;
    detail: string;
    /** result=unknown 时必填：缺什么数据 */
    missing?: string;
}

export interface ProcessAlternative { pdk: string; rejected_because: string }

export type ProcessPlanStatus = 'proposed' | 'confirmed';

export interface ProcessPlanChip {
    chip: string;
    kind: ChipKind;
    proposal: { pdk: string; variant: string | null };
    basis: ProcessBasis[];
    feasibility: ProcessFeasibility[];
    alternatives: ProcessAlternative[];
    /** 新芯片登记 chips.json 时用的 paths（缺省按 kind 取） */
    paths?: string[];
    status: ProcessPlanStatus;
    confirmed_by: string | null;
    confirmed_at: string | null;
    /** 确认时的 process_plan.rev */
    confirmed_rev?: number | null;
    /** 用户之后在界面里选了不同的 PDK：以这次用户动作为准（chips.json 里就是它），需求表上并列显示；再点“确认”则改回这一行 */
    override?: { pdk: string; variant: string | null; by: string; at: string };
}

export interface ProcessPlan {
    rev: number;
    chips: ProcessPlanChip[];
}

export const FABRICATION_TARGETS = ['simulation_only', 'shuttle_tapeout'] as const;
export type FabricationTarget = typeof FABRICATION_TARGETS[number];

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const KINDS: ChipKind[] = ['digital', 'analog', 'pic'];

/** 宽松读 requirements 文件里的 process_plan；读不懂的行丢掉 */
export function parseProcessPlan(raw: unknown): ProcessPlan | undefined {
    if (!isObj(raw) || !Array.isArray(raw.chips)) {
        return undefined;
    }
    const chips: ProcessPlanChip[] = [];
    for (const c of raw.chips) {
        if (!isObj(c) || !str(c.chip) || !KINDS.includes(c.kind as ChipKind) || !isObj(c.proposal) || !str(c.proposal.pdk)) {
            continue;
        }
        const confirmed = c.status === 'confirmed';
        chips.push({
            chip: str(c.chip), kind: c.kind as ChipKind,
            proposal: { pdk: str(c.proposal.pdk), variant: str(c.proposal.variant) || null },
            basis: (Array.isArray(c.basis) ? c.basis : []).filter((b): b is Record<string, unknown> => isObj(b) && !!str(b.need))
                .map(b => ({ need: str(b.need), value: (['string', 'number', 'boolean'].includes(typeof b.value) ? b.value : null) as ProcessBasis['value'] })),
            feasibility: (Array.isArray(c.feasibility) ? c.feasibility : []).filter((f): f is Record<string, unknown> => isObj(f) && !!str(f.check))
                .map(f => ({
                    check: str(f.check), need: str(f.need) || undefined,
                    result: (FEASIBILITY_RESULTS as readonly unknown[]).includes(f.result) ? f.result as FeasibilityResult : 'unknown',
                    detail: str(f.detail), missing: str(f.missing) || undefined,
                })),
            alternatives: (Array.isArray(c.alternatives) ? c.alternatives : []).filter((a): a is Record<string, unknown> => isObj(a) && !!str(a.pdk))
                .map(a => ({ pdk: str(a.pdk), rejected_because: str(a.rejected_because) })),
            paths: Array.isArray(c.paths) ? c.paths.filter((p): p is string => typeof p === 'string' && !!p) : undefined,
            status: confirmed ? 'confirmed' : 'proposed',
            confirmed_by: confirmed ? str(c.confirmed_by) || null : null,
            confirmed_at: confirmed ? str(c.confirmed_at) || null : null,
            confirmed_rev: confirmed && Number.isInteger(c.confirmed_rev) ? c.confirmed_rev as number : undefined,
            override: isObj(c.override) && str(c.override.pdk) && str(c.override.by) && str(c.override.at)
                ? { pdk: str(c.override.pdk), variant: str(c.override.variant) || null, by: str(c.override.by), at: str(c.override.at) } : undefined,
        });
    }
    return { rev: Number.isInteger(raw.rev) && (raw.rev as number) > 0 ? raw.rev as number : 1, chips };
}

/** 一行里不允许确认的原因（violated 的可行性结论、没有任何依据）；空 = 可以确认 */
export function confirmBlockers(row: ProcessPlanChip): string[] {
    const out: string[] = [];
    if (row.feasibility.some(f => f.result === 'violated')) {
        out.push('A feasibility check is violated.');
    }
    return out;
}

const capOf = (caps: readonly PdkCapability[], id: string): PdkCapability | undefined => caps.find(c => c.id === id);

const rejected = (m: string): { message: string } => ({ message: `Nothing recorded: ${m}` });

/**
 * Agent 提议一颗芯片的工艺。校验：PDK 在能力表且已装、类别相容、变体在 variants 里、fabrication_target、
 * 每条可行性结论与能力表一致（表里写明没有的器件必须报 gap；表里没有的器件不得报 pass）、unknown 写明缺什么数据、gap 写明情况。
 * 返回要写入的行（status 恒为 proposed）；不改文档，写入由调用方做（upsertProcessRow）。
 */
export function planProcessProposal(
    args: Record<string, unknown>, caps: readonly PdkCapability[], current: ProcessPlan | undefined, fabricationTarget: string | undefined,
): { row: ProcessPlanChip; result: string } | { message: string } {
    if (args.status !== undefined && args.status !== 'proposed') {
        return rejected('you can only propose; a row becomes confirmed when the user confirms it in the Requirements table.');
    }
    const chip = str(args.chip);
    if (!chip || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(chip)) {
        return rejected('"chip" must be a short name (letters, digits, . _ -).');
    }
    const kind = str(args.kind) as ChipKind;
    if (!KINDS.includes(kind)) {
        return rejected('"kind" must be digital, analog or pic.');
    }
    const prop = isObj(args.proposal) ? args.proposal : { pdk: args.pdk, variant: args.variant };
    const pdk = str(prop.pdk);
    const cap = capOf(caps, pdk);
    const installed = caps.filter(c => c.installed && c.kinds.includes(kind)).map(c => c.id);
    if (!cap) {
        return rejected(`PDK "${pdk}" is not in the capability table. Call ${PDK_LIST_FUNCTION_ID}; installed PDKs for a ${kind} chip: ${installed.join(', ') || 'none'}.`);
    }
    if (!cap.installed) {
        return rejected(`PDK "${pdk}" is registered but not installed, so it cannot be proposed. Installed PDKs for a ${kind} chip: ${installed.join(', ') || 'none'}.`);
    }
    if (!cap.kinds.includes(kind)) {
        return rejected(`PDK "${pdk}" is not for ${kind} chips (it serves: ${cap.kinds.join(', ')}). Installed PDKs for a ${kind} chip: ${installed.join(', ') || 'none'}.`);
    }
    const variant = str(prop.variant) || null;
    if (variant && !cap.variants.some(v => v.id === variant)) {
        return rejected(`variant "${variant}" is not a variant of ${pdk} (${cap.variants.map(v => v.id).join(', ') || 'none'}).`);
    }
    if (fabricationTarget === 'shuttle_tapeout' && !cap.fabricable) {
        return rejected(`${pdk} cannot be fabricated and fabrication_target is shuttle_tapeout. Pick a fabricable PDK, or ask the user to change fabrication_target.`);
    }
    const basis: ProcessBasis[] = [];
    for (const b of Array.isArray(args.basis) ? args.basis : []) {
        if (isObj(b) && str(b.need)) {
            basis.push({ need: str(b.need), value: (['string', 'number', 'boolean'].includes(typeof b.value) ? b.value : null) as ProcessBasis['value'] });
        }
    }
    const feasibility: ProcessFeasibility[] = [];
    for (const f of Array.isArray(args.feasibility) ? args.feasibility : []) {
        if (!isObj(f) || !str(f.check)) {
            return rejected('every feasibility entry needs "check", "result" and "detail".');
        }
        const result = f.result as FeasibilityResult;
        if (!FEASIBILITY_RESULTS.includes(result)) {
            return rejected(`feasibility result must be one of ${FEASIBILITY_RESULTS.join(', ')}.`);
        }
        const entry: ProcessFeasibility = { check: str(f.check), need: str(f.need) || undefined, result, detail: str(f.detail), missing: str(f.missing) || undefined };
        if (result === 'unknown' && !entry.missing) {
            return rejected(`feasibility "${entry.check}" is unknown: say in "missing" which data is missing.`);
        }
        if ((result === 'gap' || result === 'violated') && !entry.detail) {
            return rejected(`feasibility "${entry.check}" is ${result}: say in "detail" what is missing and, for a gap, how it is covered (theory model / external import).`);
        }
        if (entry.check === 'device_available' && entry.need) {
            const dev = cap.devices[entry.need];
            if (dev && !dev.available && result !== 'gap' && result !== 'violated') {
                return rejected(`the capability table says ${pdk} has no "${entry.need}" (${dev.source}); report this check as gap, not ${result}.`);
            }
            if (!dev && result === 'pass') {
                return rejected(`"${entry.need}" is not listed in the capability table of ${pdk}, so "pass" is not supported; report unknown and say which data is missing.`);
            }
            if (dev?.available && dev.kind === 'assumed' && result === 'pass') {
                return rejected(`the table lists "${entry.need}" for ${pdk} only as an assumption (${dev.source}); report it as unknown or gap, not pass.`);
            }
        }
        feasibility.push(entry);
    }
    const alternatives: ProcessAlternative[] = [];
    for (const a of Array.isArray(args.alternatives) ? args.alternatives : []) {
        if (isObj(a) && str(a.pdk)) {
            alternatives.push({ pdk: str(a.pdk), rejected_because: str(a.rejected_because) });
        }
    }
    const old = current?.chips.find(r => r.chip === chip);
    if (old && old.status === 'confirmed' && old.proposal.pdk === pdk && old.proposal.variant === variant) {
        return rejected(`"${chip}" is already confirmed with ${pdk}${variant ? `:${variant}` : ''}; nothing changed.`);
    }
    const paths = Array.isArray(args.paths) ? args.paths.filter((p): p is string => typeof p === 'string' && !!p.trim() && !p.startsWith('/') && !p.includes('..')) : undefined;
    const row: ProcessPlanChip = {
        chip, kind, proposal: { pdk, variant }, basis, feasibility, alternatives,
        ...paths?.length ? { paths } : {},
        status: 'proposed', confirmed_by: null, confirmed_at: null,
    };
    return { row, result: JSON.stringify({ recorded: chip, status: 'proposed', waitingFor: 'user to confirm in the Requirements table (Process selection)' }) };
}

/** 把提议行写进计划：同芯片替换，否则追加；rev + 1 */
export function upsertProcessRow(plan: ProcessPlan | undefined, row: ProcessPlanChip): ProcessPlan {
    const chips = [...(plan?.chips ?? [])];
    const i = chips.findIndex(r => r.chip === row.chip);
    if (i >= 0) {
        chips[i] = row;
    } else {
        chips.push(row);
    }
    return { rev: (plan?.rev ?? 0) + 1, chips };
}

/** 用户拒绝一行提议：删掉它（已确认的行不动：chips.json 里已经落盘，改要重新提议） */
export function removeProposedRow(plan: ProcessPlan | undefined, chip: string): ProcessPlan | undefined {
    if (!plan) {
        return plan;
    }
    return { ...plan, chips: plan.chips.filter(r => r.chip !== chip || r.status === 'confirmed') };
}

/** 确认成功（chips.json 已写）后更新计划里的这一行 */
export function markConfirmed(plan: ProcessPlan, chip: string, by: string, at: string): ProcessPlan {
    return { ...plan, chips: plan.chips.map(r => r.chip === chip ? { ...r, status: 'confirmed', confirmed_by: by, confirmed_at: at, confirmed_rev: plan.rev, override: undefined } : r) };
}

export const DEFAULT_PATHS: Record<ChipKind, (name: string) => string[]> = {
    pic: () => ['pic/**'],
    analog: n => [`analog/${n}/**`],
    digital: n => [`out/${n}/**`],
};

export interface CommitInput {
    /** 现有 chips.json 的文本；没有这个文件 = undefined */
    chipsText: string | undefined;
    row: ProcessPlanChip;
    cap: PdkCapability;
    /** 需求文件名（去掉 .req.json），写进 basis_ref */
    slug: string;
    rev: number;
    by: string;
    at: string;
    /** 理论模型条目（gdsfactory-generic）：判定 gap 的器件能否由它代替 */
    theoryCap?: PdkCapability;
}

/**
 * 在 chips.json 的原始 JSON 对象上写一颗芯片的 process 块（确认与界面选择共用）：芯片不存在就按 kind 的缺省 paths 新建；
 * 未识别的字段原样保留；键序固定（pdk_digest 在 digest 前）。source = "ui" 记“用户在界面选择”（Agent 确认的块不带这个键）。
 * 返回错误文字；成功返回 undefined。
 */
function writeChipProcess(
    root: Record<string, unknown>, def: { name: string; kind: ChipKind; paths?: string[] }, cap: PdkCapability, variant: string | null,
    basisRef: string, confirmed: { by: string; at: string; rev: number }, source: 'ui' | undefined, hybrid?: HybridPlan,
): string | undefined {
    root.schema = 2;
    const chips = root.chips as unknown[];
    let chip = chips.find((c): c is Record<string, unknown> => isObj(c) && c.name === def.name);
    if (chip && chip.kind !== def.kind) {
        return `chips.json already has "${def.name}" as kind "${String(chip.kind)}", not "${def.kind}".`;
    }
    if (!chip) {
        chip = { name: def.name, kind: def.kind, pdk: cap.id, paths: def.paths ?? DEFAULT_PATHS[def.kind](def.name) };
        chips.push(chip);
    }
    chip.pdk = cap.id;
    const old = isObj(chip.process) ? chip.process : {};
    const allow: Record<string, string[]> = {};
    if (variant) {
        for (const k of cap.allow_keys ?? []) {
            if (k.endsWith('_variant')) {
                allow[k] = [variant];
            }
        }
    }
    const block: Record<string, unknown> = {
        ...old, pdk: cap.id, variant, allow,
        options: isObj(old.options) ? old.options : {},
        basis_ref: basisRef,
        confirmed,
    };
    // 键序固定（pdk_digest 在 digest 前），同一输入再确认得到逐字节相同的文件
    delete block.source;
    delete block.hybrid;
    delete block.theory_devices;
    delete block.device_sources;
    delete block.pdk_digest;
    delete block.digest;
    if (source) {
        block.source = source;
    }
    if (hybrid && hybrid.theory.length) {
        // 混合结构：记 hybrid、理论模型器件、每个器件的来源；确认者与时间就是 confirmed.by / at（用户点了“仍然使用”或需求表的确认）
        block.hybrid = true;
        block.theory_devices = hybrid.theory;
        block.device_sources = hybrid.sources;
    }
    if (cap.tree_digest) {
        block.pdk_digest = cap.tree_digest;
    }
    block.digest = processDigest(block);
    chip.process = block;
    return undefined;
}

/**
 * 确认后的确定性写入：返回新的 chips.json 文本。在原始 JSON 上改，顶层 / 芯片 / process 块里不认识的字段原样保留；
 * 写出前再过一遍 parseChips（带能力表），不合格就不写。既有文件读不懂时不覆盖（返回错误）。
 */
export function commitProcess(input: CommitInput): { text: string } | { error: string } {
    const { chipsText, row, cap, slug, rev, by, at } = input;
    if (confirmBlockers(row).length) {
        return { error: `${row.chip}: ${confirmBlockers(row).join(' ')}` };
    }
    if (!cap.installed) {
        return { error: `PDK "${cap.id}" is not installed.` };
    }
    let root: Record<string, unknown>;
    if (chipsText === undefined) {
        root = { schema: 2, chips: [] };
    } else {
        try {
            const j = JSON.parse(chipsText);
            if (!isObj(j) || !Array.isArray(j.chips)) {
                return { error: 'chips.json exists but is not {"schema": …, "chips": [...]}; fix or remove it first.' };
            }
            root = j;
        } catch (e) {
            return { error: `chips.json is not valid JSON (${e instanceof Error ? e.message : e}); fix or remove it first.` };
        }
    }
    if (typeof root.schema === 'number' && root.schema > 2) {
        return { error: `chips.json schema ${root.schema} is newer than this version understands.` };
    }
    // Agent 提议里对有源器件报了 gap（PDK 没有、改用理论模型），用户点确认 = 同意混合；模型不能代确认
    const gapDevs = row.kind === 'pic' ? row.feasibility.filter(f => f.check === 'device_available' && f.result === 'gap' && f.need && cap.devices[f.need]?.available === false).map(f => f.need!) : [];
    const hp = gapDevs.length ? planHybrid(cap, [...gapDevs, ...Object.keys(cap.devices).filter(d => cap.devices[d].available)], input.theoryCap) : undefined;
    const w = writeChipProcess(root, { name: row.chip, kind: row.kind, paths: row.paths }, cap, row.proposal.variant,
        `requirements/${slug}.req.json#process_plan/${row.chip}@rev${rev}`, { by, at, rev }, undefined, hp);
    if (w) {
        return { error: w };
    }
    const text = JSON.stringify(root, undefined, 2) + '\n';
    const opts: ParseChipsOptions = { capabilities: [{ id: cap.id, installed: cap.installed, variants: cap.variants, allow_keys: cap.allow_keys, tree_digest: cap.tree_digest }] };
    // 其他芯片的 PDK 不在传入的能力表里，只对这一颗芯片的错误负责
    const parsed = parseChips(text, opts);
    const mine = parsed.errors.filter(e => e.includes(`(${row.chip})`) || !/chips\[\d+\] \(/.test(e));
    if (mine.length) {
        return { error: mine.join(' ') };
    }
    return { text };
}

/**
 * 界面选择写入（设计稿的“前端不做选择表单”后来修改为：界面也是选 PDK 的入口，与 Agent 提议并存）。
 * 与确认一样只经后端确定性动作写 chips.json；source 记 "ui"，basis_ref 为 "ui:selection"，confirmed = {by, at, rev: 0}（rev 0 = 不来自需求表）。
 * 校验：PDK 已装且在能力表、类别相容（光子芯片不能选电子 PDK，反之亦然）、变体在 variants 内。
 * 与当前相同（PDK 与变体都一样）= 不改动，返回 changed:false。
 * digest 变化 = 依赖该工艺的环节在 stage.json 里记的 process_digest 不再匹配，dse 的 process_check 判过期（旧产物保留）；这里只报告 changed 与前后摘要。
 */
export interface SelectInput {
    chipsText: string | undefined;
    chip: { name: string; kind: ChipKind; paths?: string[] };
    cap: PdkCapability;
    variant: string | null;
    by: string;
    at: string;
    /** 本次链路需要的器件（缺省：调制器与探测器）；只对光子芯片有意义 */
    required?: string[];
    theoryCap?: PdkCapability;
    /** 用户已在警告框里点了“仍然使用”；没有它而会产生混合结构 = 不写，返回 needsConfirm */
    confirmHybrid?: boolean;
}

export type SelectOutput =
    | { needsConfirm: true; theory: string[]; pdk: string }
    | { changed: false; digest?: string }
    | { changed: true; text: string; digest: string; previousDigest?: string };

export function selectProcess(input: SelectInput): SelectOutput | { error: string } {
    const { chipsText, chip, cap, variant, by, at } = input;
    const required = input.required ?? DEFAULT_REQUIRED_DEVICES;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(chip.name)) {
        return { error: `"${chip.name}" is not a valid chip name (letters, digits, . _ -).` };
    }
    if (!KINDS.includes(chip.kind)) {
        return { error: '"kind" must be digital, analog or pic.' };
    }
    if (!cap.installed) {
        return { error: `PDK "${cap.id}" is registered but not installed.` };
    }
    if (!cap.kinds.includes(chip.kind)) {
        return { error: `PDK "${cap.id}" is not for ${chip.kind} chips (it serves: ${cap.kinds.join(', ')}).` };
    }
    if (variant && !cap.variants.some(v => v.id === variant)) {
        return { error: `Variant "${variant}" is not a variant of ${cap.id} (${cap.variants.map(v => v.id).join(', ') || 'none'}).` };
    }
    const hp = chip.kind === 'pic' ? planHybrid(cap, required, input.theoryCap) : undefined;
    if (hp?.unsupported.length) {
        return { error: `${cap.id} has no ${hp.unsupported.map(deviceLabel).join(', ')} and no theory model covers it; this selection is not allowed.` };
    }
    let root: Record<string, unknown>;
    if (chipsText === undefined) {
        root = { schema: 2, chips: [] };
    } else {
        try {
            const j = JSON.parse(chipsText);
            if (!isObj(j) || !Array.isArray(j.chips)) {
                return { error: 'chips.json exists but is not {"schema": …, "chips": [...]}; fix or remove it first.' };
            }
            root = j;
        } catch (e) {
            return { error: `chips.json is not valid JSON (${e instanceof Error ? e.message : e}); fix or remove it first.` };
        }
    }
    if (typeof root.schema === 'number' && root.schema > 2) {
        return { error: `chips.json schema ${root.schema} is newer than this version understands.` };
    }
    const cur = (root.chips as unknown[]).find((c): c is Record<string, unknown> => isObj(c) && c.name === chip.name);
    const curP = cur && isObj(cur.process) ? cur.process : undefined;
    const previousDigest = typeof curP?.digest === 'string' ? curP.digest : undefined;
    const sameHybrid = JSON.stringify(curP?.theory_devices ?? []) === JSON.stringify(hp?.theory ?? []);
    if (curP ? curP.pdk === cap.id && (curP.variant ?? null) === variant && sameHybrid : cur?.pdk === cap.id && !variant && !hp?.theory.length) {
        // 与当前相同：不改文件。旧版（没有 process 块）的同一个 PDK 也算相同，不悄悄升级它
        return { changed: false, digest: previousDigest };
    }
    if (hp?.theory.length && !input.confirmHybrid) {
        return { needsConfirm: true, theory: hp.theory, pdk: cap.id };
    }
    const w = writeChipProcess(root, chip, cap, variant, 'ui:selection', { by, at, rev: 0 }, 'ui', hp);
    if (w) {
        return { error: w };
    }
    const text = JSON.stringify(root, undefined, 2) + '\n';
    const parsed = parseChips(text, { capabilities: [{ id: cap.id, installed: cap.installed, variants: cap.variants, allow_keys: cap.allow_keys, tree_digest: cap.tree_digest }] });
    const mine = parsed.errors.filter(e => e.includes(`(${chip.name})`) || !/chips\[\d+\] \(/.test(e));
    if (mine.length) {
        return { error: mine.join(' ') };
    }
    const digest = ((root.chips as unknown[]).find((c): c is Record<string, unknown> => isObj(c) && c.name === chip.name)!.process as Record<string, unknown>).digest as string;
    return { changed: true, text, digest, previousDigest };
}

/**
 * 用户在界面选了 PDK 之后，对需求表里同芯片的行做对账：以最近一次用户动作为准。
 * 同一 PDK / 变体：待确认行直接记为已确认（来源仍是界面选择，确认人 = 选择者）；不同：行保留，记 override 让两者并排可见。
 */
export function reconcileWithSelection(plan: ProcessPlan | undefined, chip: string, pdk: string, variant: string | null, by: string, at: string): ProcessPlan | undefined {
    if (!plan || !plan.chips.some(r => r.chip === chip)) {
        return plan;
    }
    return {
        ...plan, chips: plan.chips.map(r => {
            if (r.chip !== chip) {
                return r;
            }
            const same = r.proposal.pdk === pdk && r.proposal.variant === variant;
            if (same) {
                return r.status === 'proposed'
                    ? { ...r, status: 'confirmed' as const, confirmed_by: by, confirmed_at: at, confirmed_rev: plan.rev, override: undefined }
                    : { ...r, override: undefined };
            }
            return { ...r, override: { pdk, variant, by, at } };
        }),
    };
}
