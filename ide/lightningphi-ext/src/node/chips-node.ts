import * as fs from 'fs';
import * as path from 'path';
import { CHIPS_FILE, ChipDef, ChipsConfig, PDKS, PdkCapability, PdkInfo, chipForFile, parseChips } from '../common/chips';
import { describeChips } from '../common/chip-process-view';
import type { ChipContextReport } from '../common/layout-protocol';
import { parseProcessPlan } from '../common/process-plan';

const cache = new Map<string, { mtime: number; config?: ChipsConfig; errors: string[] }>();

/** 工作区根目录的 chips.json（按修改时间缓存）；没有这个文件时 config 为 undefined */
export async function readChips(root: string): Promise<{ config?: ChipsConfig; errors: string[] }> {
    const file = path.join(root, CHIPS_FILE);
    let mtime: number;
    try {
        mtime = (await fs.promises.stat(file)).mtimeMs;
    } catch {
        return { errors: [] };
    }
    const hit = cache.get(file);
    if (hit?.mtime === mtime) {
        return hit;
    }
    const parsed = parseChips(await fs.promises.readFile(file, 'utf8'));
    cache.set(file, { mtime, ...parsed });
    return parsed;
}

/** 没配置 PDK 根时用的占位：一个不存在的绝对路径，各处照「PDK 没装」处理（不能用空串：path.join 会变成相对路径，`${pdkRoot}/` 前缀判断会对所有绝对路径成立） */
export const PDK_ROOT_UNSET = '/nonexistent';

/**
 * PDK 根目录：设置项 lightningflow.pdk.root（前端经 RPC 传来）优先；为空则取 IDE 服务器的环境变量 PDK_ROOT（部署配置给出）；
 * 都没有就是 PDK_ROOT_UNSET。代码里不写任何缺省的机器路径。
 */
export function resolvePdkRoot(pdkRoot?: string, env: NodeJS.ProcessEnv = process.env): string {
    const v = (pdkRoot ?? '').trim() || (env.PDK_ROOT ?? '').trim();
    return v ? v.replace(/\/+$/, '') || '/' : PDK_ROOT_UNSET;
}

/** 文件所属的工作区根、芯片和 PDK（PDK 文件的绝对路径按 pdkRoot 展开） */
export async function chipOf(roots: string[], file: string, pdkRootIn?: string): Promise<{ root?: string; chip?: ChipDef; pdk?: PdkInfo; pdkPath?: (rel?: string) => string | undefined }> {
    const pdkRoot = resolvePdkRoot(pdkRootIn);
    const root = roots.filter(r => file.startsWith(`${r}/`)).sort((a, b) => b.length - a.length)[0];
    if (!root) {
        return {};
    }
    const { config } = await readChips(root);
    const chip = chipForFile(config, path.relative(root, file));
    const pdk = chip ? PDKS[chip.pdk] : undefined;
    return {
        root, chip, pdk,
        pdkPath: rel => {
            if (!rel) {
                return undefined;
            }
            const p = path.join(pdkRoot, rel);
            return fs.existsSync(p) ? p : undefined;
        },
    };
}

/** 需求文件里这颗芯片的可行性结论（basis_ref = requirements/<slug>.req.json#process_plan/<chip>@revN）：gap / violated / unknown 各一条文字 */
function planGaps(root: string, chip: ChipDef): string[] {
    const ref = chip.process?.basis_ref;
    const m = ref && /^(requirements\/[^#/]+\.req\.json)#process_plan\/([^@]+)@rev\d+$/.exec(ref);
    if (!m) {
        return [];
    }
    try {
        const file = path.join(root, m[1]);
        if (!file.startsWith(`${root}${path.sep}`)) {
            return [];
        }
        const plan = parseProcessPlan((JSON.parse(fs.readFileSync(file, 'utf8')) as { process_plan?: unknown }).process_plan);
        const row = plan?.chips.find(c => c.chip === m[2]);
        return (row?.feasibility ?? []).filter(f => f.result !== 'pass')
            .map(f => `${f.result} · ${f.need ?? f.check}: ${f.detail}${f.missing ? ` (missing: ${f.missing})` : ''}`);
    } catch {
        return [];
    }
}

/**
 * 工作区里第一个有 chips.json 的根：每颗芯片的 PDK、来源与提示（只读显示用）。
 * capabilities = 能力表（process-service 的 loadCapabilities：内置 + 保密摘要），已装与 pdk_digest 都按它判断
 * authoritative = 能力表的已装状态来自工具服务（sandbox 模式），没配 PDK 根也能判断
 */
export async function chipContexts(roots: string[], pdkRootIn?: string, capabilities?: PdkCapability[], authoritative = false): Promise<ChipContextReport> {
    const pdkRoot = resolvePdkRoot(pdkRootIn);
    for (const root of roots) {
        const file = path.join(root, CHIPS_FILE);
        if (!fs.existsSync(file)) {
            continue;
        }
        const { config, errors } = await readChips(root);
        if (!config) {
            return { chips: [], error: errors[0] ?? `${CHIPS_FILE} could not be read` };
        }
        const rootKnown = pdkRoot !== PDK_ROOT_UNSET;
        // 没配置 PDK 根、工具服务也没给清单：没法判断已装与否，不提示（宁可不提示也不误报）
        const installed = rootKnown || authoritative ? new Set(config.chips.map(c => c.process?.pdk ?? c.pdk).filter(id => {
            const cap = capabilities?.find(x => x.id === id);
            return cap?.installed ?? fs.existsSync(path.join(pdkRoot, id));
        })) : undefined;
        const gaps: Record<string, string[]> = {};
        for (const c of config.chips) {
            gaps[c.name] = planGaps(root, c);
        }
        return { chips: describeChips(config, { pdkRoot: rootKnown ? pdkRoot : undefined, installed, capabilities, gaps }), root };
    }
    return { chips: [] };
}
