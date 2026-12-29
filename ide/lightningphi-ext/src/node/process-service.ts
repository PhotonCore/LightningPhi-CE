import * as fs from 'fs';
import * as path from 'path';
import { injectable } from '@theia/core/shared/inversify';
import { CHIPS_FILE } from '../common/chips';
import { BUILTIN_PDK_CAPABILITIES, PdkCapability, capabilitySummaryParser, withRegisteredAllowKeys } from '../common/pdk-capabilities';
import { CAPABILITIES_DIR, ConfidentialSaveRequest, ConfidentialSaveResult, ProcessCommitRequest, ProcessCommitResult, ProcessSelectRequest, ProcessSelectResult, ProcessService } from '../common/process-protocol';
import { THEORY_PDK } from '../common/hybrid';
import { commitProcess, parseProcessPlan, selectProcess } from '../common/process-plan';
import { REQUIREMENTS_DIR, REQUIREMENTS_EXT } from '../common/requirements';
import { PDK_ROOT_UNSET, resolvePdkRoot } from './chips-node';
import { isolationMode } from './tool-backend/mode';
import { platformBackend } from './tool-backend/sandbox-hooks';

/** PDK 目录存在（只 stat，不读内容）；PDK 根没配置时一律没装 */
function dirExists(root: string, id: string): boolean {
    if (root === PDK_ROOT_UNSET || id.includes('/') || id.includes('..')) {
        return false;
    }
    try {
        return fs.statSync(path.join(root, id)).isDirectory();
    } catch {
        return false;
    }
}

/**
 * sandbox 模式（装好的产品）：会话容器里按设计没有任何 PDK（也没有 PDK_ROOT），按目录判断会把装了的全判成未装。
 * 已装清单只认平台工具服务：GET /v1/tools 里各工具的 pdk_choices（只有 id，没有路径）。工具服务问不到时按一个都没装处理。
 * local 模式返回 undefined：仍按 PDK 根里有无目录判断。
 */
export async function servicePdks(env: NodeJS.ProcessEnv = process.env): Promise<ReadonlySet<string> | undefined> {
    if (isolationMode(env) !== 'sandbox') {
        return undefined;
    }
    try {
        return new Set(((await platformBackend(env)!.tools()) ?? []).flatMap(t => t.pdk_choices ?? []));
    } catch (e) {
        console.warn(`cannot ask the tool service which PDKs are installed: ${e instanceof Error ? e.message : e}`);
        return new Set();
    }
}

/**
 * 能力表：内置条目 + <PDK 根>/capabilities/*.json 里管理员给的保密 PDK 摘要（同 id 的内置条目优先，保密摘要不能覆盖已登记的公开 PDK）。
 * service = servicePdks() 的结果：给了它，内置条目的已装与否只认它（设置项指的目录不算数）。
 */
export function loadCapabilities(pdkRootIn?: string, env: NodeJS.ProcessEnv = process.env, service?: ReadonlySet<string>): PdkCapability[] {
    const root = resolvePdkRoot(pdkRootIn, env);
    const has = (id: string): boolean => service ? service.has(id) : dirExists(root, id);
    const out: PdkCapability[] = BUILTIN_PDK_CAPABILITIES.map(withRegisteredAllowKeys).map(c => ({ ...c, installed: c.id === 'gdsfactory-generic' ? true : has(c.id) }));
    if (root !== PDK_ROOT_UNSET) {
        const dir = path.join(root, CAPABILITIES_DIR);
        let files: string[] = [];
        try {
            files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort();
        } catch {
            // 没有摘要目录
        }
        for (const f of files) {
            try {
                const cap = capabilitySummaryParser()?.(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
                if (cap && !out.some(c => c.id === cap.id)) {
                    out.push({ ...cap, installed: dirExists(root, cap.id) });
                }
            } catch {
                // 读不懂的摘要跳过
            }
        }
    }
    return out;
}

/** 原子写：同目录临时文件 + rename，保留原文件权限 */
function writeAtomic(file: string, text: string): void {
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    let mode: number | undefined;
    try {
        mode = fs.statSync(file).mode & 0o777;
    } catch {
        // 新文件
    }
    fs.writeFileSync(tmp, text, { mode });
    try {
        fs.renameSync(tmp, file);
    } catch (e) {
        fs.rmSync(tmp, { force: true });
        throw e;
    }
}

@injectable()
export class ProcessServiceImpl implements ProcessService {

    async listPdks(pdkRoot?: string): Promise<PdkCapability[]> {
        return loadCapabilities(pdkRoot, process.env, await servicePdks());
    }

    async commitProcess(req: ProcessCommitRequest): Promise<ProcessCommitResult> {
        return commitProcessAt(req, undefined, process.env, await servicePdks());
    }

    async selectProcess(req: ProcessSelectRequest): Promise<ProcessSelectResult> {
        return selectProcessAt(req, undefined, process.env, await servicePdks());
    }

    async saveConfidential(req: ConfidentialSaveRequest): Promise<ConfidentialSaveResult> {
        return saveConfidentialAt(req);
    }

    async removeConfidential(id: string, pdkRoot?: string): Promise<ConfidentialSaveResult> {
        return removeConfidentialAt(id, pdkRoot);
    }
}

/** 界面选择：读 chips.json → 纯函数 selectProcess → 原子写；能力表只认后端自己读的（前端传来的 PDK 名必须在表里且已装） */
export function selectProcessAt(req: ProcessSelectRequest, now: () => Date = () => new Date(), env: NodeJS.ProcessEnv = process.env,
    service?: ReadonlySet<string>): ProcessSelectResult {
    const root = path.resolve(req.root);
    const caps = loadCapabilities(req.pdkRoot, env, service);
    const cap = caps.find(c => c.id === req.pdk);
    if (!cap) {
        return { ok: false, error: `PDK "${req.pdk}" is not in the capability table.` };
    }
    const file = path.join(root, CHIPS_FILE);
    let chipsText: string | undefined;
    try {
        chipsText = fs.readFileSync(file, 'utf8');
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
            return { ok: false, error: `Cannot read ${CHIPS_FILE}: ${e instanceof Error ? e.message : e}` };
        }
    }
    const by = (req.by ?? '').trim().slice(0, 120) || 'user';
    const at = now().toISOString();
    const r = selectProcess({
        chipsText, chip: { name: req.chip, kind: req.kind }, cap, variant: req.variant || null, by, at,
        required: req.required, confirmHybrid: req.confirmHybrid === true, theoryCap: caps.find(c => c.id === THEORY_PDK),
    });
    if ('error' in r) {
        return { ok: false, error: r.error };
    }
    if ('needsConfirm' in r) {
        return { ok: true, needsConfirm: true, theoryDevices: r.theory, pdk: r.pdk };
    }
    if (!r.changed) {
        return { ok: true, changed: false };
    }
    try {
        writeAtomic(file, r.text);
    } catch (e) {
        return { ok: false, error: `Cannot write ${CHIPS_FILE}: ${e instanceof Error ? e.message : e}` };
    }
    return { ok: true, changed: true, at, by, digest: r.digest, previousDigest: r.previousDigest };
}

export function commitProcessAt(req: ProcessCommitRequest, now: () => Date = () => new Date(), env: NodeJS.ProcessEnv = process.env,
    service?: ReadonlySet<string>): ProcessCommitResult {
    const root = path.resolve(req.root);
    if (!/^[A-Za-z0-9._-]+$/.test(req.slug)) {
        return { ok: false, error: 'Invalid requirements session name.' };
    }
    // 行取自磁盘上的需求文件（不接受前端 / 模型传来的内容）
    const reqFile = path.join(root, REQUIREMENTS_DIR, req.slug + REQUIREMENTS_EXT);
    let plan;
    try {
        plan = parseProcessPlan((JSON.parse(fs.readFileSync(reqFile, 'utf8')) as { process_plan?: unknown }).process_plan);
    } catch (e) {
        return { ok: false, error: `Cannot read ${REQUIREMENTS_DIR}/${req.slug}${REQUIREMENTS_EXT}: ${e instanceof Error ? e.message : e}` };
    }
    const row = plan?.chips.find(r => r.chip === req.chip);
    if (!plan || !row) {
        return { ok: false, error: `There is no process proposal for "${req.chip}" in this session.` };
    }
    const caps = loadCapabilities(req.pdkRoot, env, service);
    const cap = caps.find(c => c.id === row.proposal.pdk);
    if (!cap) {
        return { ok: false, error: `PDK "${row.proposal.pdk}" is not in the capability table.` };
    }
    const file = path.join(root, CHIPS_FILE);
    let chipsText: string | undefined;
    try {
        chipsText = fs.readFileSync(file, 'utf8');
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
            return { ok: false, error: `Cannot read ${CHIPS_FILE}: ${e instanceof Error ? e.message : e}` };
        }
    }
    const by = (req.by ?? '').trim().slice(0, 120) || 'user';
    const at = now().toISOString();
    const r = commitProcess({ chipsText, row, cap, slug: req.slug, rev: plan.rev, by, at, theoryCap: caps.find(c => c.id === THEORY_PDK) });
    if ('error' in r) {
        return { ok: false, error: r.error };
    }
    try {
        writeAtomic(file, r.text);
    } catch (e) {
        return { ok: false, error: `Cannot write ${CHIPS_FILE}: ${e instanceof Error ? e.message : e}` };
    }
    return { ok: true, at, by, rev: plan.rev };
}

function capabilitiesDir(pdkRoot: string | undefined, env: NodeJS.ProcessEnv): { dir: string } | { error: string } {
    const root = resolvePdkRoot(pdkRoot, env);
    if (root === PDK_ROOT_UNSET) {
        return { error: 'The PDK root is not set (setting lightningflow.pdk.root or PDK_ROOT); there is no place to store the summary.' };
    }
    return { dir: path.join(root, CAPABILITIES_DIR) };
}

/** 录入保密 PDK 摘要：白名单清洗后原子写 <PDK 根>/capabilities/<id>.json；内置 PDK 的 id 不可用（它们的条目优先，写了也不会生效） */
export function saveConfidentialAt(req: ConfidentialSaveRequest, env: NodeJS.ProcessEnv = process.env): ConfidentialSaveResult {
    const parse = capabilitySummaryParser();
    if (!parse) {
        return { ok: false, error: 'Capability summaries of confidential PDKs are not supported in this edition.' };
    }
    const cap = parse(req.summary);
    if (!cap) {
        return { ok: false, error: 'The name is missing or invalid (letters, digits, ".", "_", "-"; must start with a letter or digit).' };
    }
    if (BUILTIN_PDK_CAPABILITIES.some(c => c.id === cap.id)) {
        return { ok: false, error: `"${cap.id}" is a built-in PDK name; choose another name for the confidential PDK.` };
    }
    if (cap.kinds.length === 0) {
        return { ok: false, error: 'Select at least one chip kind this PDK serves.' };
    }
    const d = capabilitiesDir(req.pdkRoot, env);
    if ('error' in d) {
        return { ok: false, error: d.error };
    }
    const { installed: _installed, ...entry } = cap;
    try {
        fs.mkdirSync(d.dir, { recursive: true });
        writeAtomic(path.join(d.dir, `${cap.id}.json`), JSON.stringify(entry, undefined, 2) + '\n');
    } catch (e) {
        return { ok: false, error: `Cannot write the summary: ${e instanceof Error ? e.message : e}` };
    }
    return { ok: true, id: cap.id };
}

export function removeConfidentialAt(id: string, pdkRoot?: string, env: NodeJS.ProcessEnv = process.env): ConfidentialSaveResult {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) {
        return { ok: false, error: 'Invalid name.' };
    }
    const d = capabilitiesDir(pdkRoot, env);
    if ('error' in d) {
        return { ok: false, error: d.error };
    }
    try {
        fs.rmSync(path.join(d.dir, `${id}.json`), { force: true });
    } catch (e) {
        return { ok: false, error: `Cannot remove the summary: ${e instanceof Error ? e.message : e}` };
    }
    return { ok: true, id };
}
