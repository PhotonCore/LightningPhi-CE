import { inject, injectable, optional, postConstruct } from '@theia/core/shared/inversify';
import { Emitter } from '@theia/core/lib/common/event';
import URI from '@theia/core/lib/common/uri';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { nls } from '@theia/core/lib/common/nls';
import {
    REQUIREMENTS_DIR, REQUIREMENTS_EXT, RequirementItem, RequirementsDoc, emptyRequirements, parseRequirements,
    requirementsMarkdown, requirementsSlug,
} from '../../common/requirements';
import { acceptRequirement, rejectRequirement, upsertRequirement } from '../../common/requirements-agent';
import { FLOW_STAGES_PATH } from '../../common/flow-stages';
import * as sandboxSnapshot from '../../common/flow-stages-sandbox.snapshot.json';
import { ISOLATION_PATH } from '../../common/isolation';
import { FlowPlan, PlanRegistry, flowPlanRun, parseFlowPlan, parsePlanRegistry } from '../../common/flow-plan';
import { FileProblem, canConfirm, fileProblems } from '../../common/requirement-vocab';
import { WorkspaceSessions } from '../workspace-sessions';
import { PreferenceService } from '@theia/core/lib/common/preferences';
import { PDK_ROOT_DEFAULT, PDK_ROOT_PREF } from '../../common/chips';
import { ProcessSigner, resolveProcessSigner } from './process-signer';
import { PdkCapability } from '../../common/pdk-capabilities';
import { ProcessSelectResult, ProcessService } from '../../common/process-protocol';
import { ProcessPlanChip, markConfirmed, reconcileWithSelection, removeProposedRow, upsertProcessRow } from '../../common/process-plan';
import { backendFsPath } from '../backend-fs-path';

export interface RequirementsSession {
    /** 文件名去掉 .req.json */
    slug: string;
    uri: URI;
    doc?: RequirementsDoc;
    error?: string;
    /** 文件被直接编辑后的格式 / 取值问题（读入时算；经界面写回后清掉）。逐条列在需求面板顶部，不静默丢弃 */
    problems?: FileProblem[];
    /** 同目录的计划快照 agentic_flowplan.<slug>.json（AI 提交的流程计划，只读）；没有这个文件时缺省 */
    plan?: { plan: FlowPlan } | { error: string };
}

/**
 * LightningAgent 的需求会话：工作区根目录下 requirements/*.req.json，一个文件一次会话。
 * 侧栏的 Sessions / Requirements 分节和主区域的 Requirements 表都读它；改动立即写回文件（同时写 .md）。
 */
@injectable()
export class RequirementsModel {

    @inject(FileService)
    protected readonly fileService!: FileService;

    @inject(WorkspaceService)
    protected readonly workspace!: WorkspaceService;

    @inject(WorkspaceSessions)
    protected readonly wsSessions!: WorkspaceSessions;

    @inject(ProcessService)
    protected readonly processService!: ProcessService;

    @inject(PreferenceService)
    protected readonly preferences!: PreferenceService;

    @inject(ProcessSigner) @optional()
    protected readonly signer: ProcessSigner | undefined;

    protected readonly onDidChangeEmitter = new Emitter<void>();
    readonly onDidChange = this.onDidChangeEmitter.event;

    sessions: RequirementsSession[] = [];
    /** 工作区注册表里的 artifacts / inputs / outputs（计划视图查缺输入用）；没有注册表 = undefined，声明缺失 = registry 为 undefined */
    planRegistry: { registry: PlanRegistry | undefined } | { error: string } | undefined;
    currentSlug: string | undefined;
    root: URI | undefined;
    loaded = false;
    /** 自己刚写过的文件：文件监听收到时不重读 */
    protected writing = new Set<string>();
    /** LightningAgent 视图打开过：之后工作区里一个需求会话都没有时自动建一个（不用先点 New session） */
    protected keepOne = false;
    protected creating: Promise<unknown> | undefined;

    @postConstruct()
    protected init(): void {
        this.workspace.onWorkspaceChanged(() => this.reload());
        this.fileService.onDidFilesChange(e => {
            if (!this.root) {
                return;
            }
            const dir = this.root.resolve(REQUIREMENTS_DIR).toString();
            if (e.changes.some(c => c.resource.toString().startsWith(dir) && !this.writing.has(c.resource.toString()))) {
                this.reload();
            }
        });
        this.reload();
    }

    get current(): RequirementsSession | undefined {
        return this.sessions.find(s => s.slug === this.currentSlug);
    }

    get dir(): URI | undefined {
        return this.root?.resolve(REQUIREMENTS_DIR);
    }

    async reload(): Promise<void> {
        const roots = await this.workspace.roots;
        this.root = roots[0]?.resource;
        const dir = this.dir;
        const sessions: RequirementsSession[] = [];
        const plans = new Map<string, { plan: FlowPlan } | { error: string }>();
        if (dir) {
            try {
                const stat = await this.fileService.resolve(dir);
                for (const child of stat.children ?? []) {
                    const planRun = child.isFile ? flowPlanRun(child.name) : undefined;
                    if (planRun) {
                        try {
                            plans.set(planRun, parseFlowPlan((await this.fileService.read(child.resource)).value.toString()));
                        } catch (e) {
                            plans.set(planRun, { error: e instanceof Error ? e.message : String(e) });
                        }
                        continue;
                    }
                    if (child.isFile && child.name.endsWith(REQUIREMENTS_EXT)) {
                        const slug = child.name.slice(0, -REQUIREMENTS_EXT.length);
                        try {
                            const text = (await this.fileService.read(child.resource)).value;
                            const doc = parseRequirements(text, slug);
                            sessions.push(doc ? { slug, uri: child.resource, doc, problems: fileProblems(text) } : { slug, uri: child.resource, error: nls.localize('lightningflow/agent/notRequirementsFile', 'not a requirements file') });
                        } catch (e) {
                            sessions.push({ slug, uri: child.resource, error: e instanceof Error ? e.message : String(e) });
                        }
                    }
                }
            } catch {
                // 还没有 requirements/ 目录
            }
        }
        sessions.forEach(s => { s.plan = plans.get(s.slug); });
        this.planRegistry = await this.readPlanRegistry();
        this.sessions = sessions.sort((a, b) => (b.doc?.updated ?? '').localeCompare(a.doc?.updated ?? '') || a.slug.localeCompare(b.slug));
        if (!this.sessions.some(s => s.slug === this.currentSlug)) {
            // 第一次读：恢复上次的活跃会话（.ide/state.local.json）
            const active = this.loaded ? undefined : (await this.wsSessions.load())?.state.activeSession;
            this.currentSlug = this.sessions.find(s => s.slug === active)?.slug ?? this.sessions[0]?.slug;
        }
        this.loaded = true;
        this.onDidChangeEmitter.fire();
        if (this.keepOne) {
            await this.ensureSession();
        }
    }

    protected async readPlanRegistry(): Promise<RequirementsModel['planRegistry']> {
        if (!this.root) {
            return undefined;
        }
        const uri = this.root.resolve(FLOW_STAGES_PATH);
        try {
            if (await this.fileService.exists(uri)) {
                return parsePlanRegistry((await this.fileService.read(uri)).value.toString());
            }
            // 装机版（sandbox）工作区里没有平台的 flow-stages.json：后端用随包的快照，这里读同一份，否则永远是“无登记表”
            return await this.isSandbox() ? parsePlanRegistry(JSON.stringify(sandboxSnapshot)) : undefined;
        } catch (e) {
            return { error: e instanceof Error ? e.message : String(e) };
        }
    }

    protected sandbox: Promise<boolean> | undefined;
    protected isSandbox(): Promise<boolean> {
        return this.sandbox ??= fetch(ISOLATION_PATH, { credentials: 'same-origin', cache: 'no-store' })
            .then(r => r.json()).then(body => body?.mode === 'sandbox', () => false);
    }

    /** 视图显示时调用：至少有一个需求会话（没有就建 Session 1），聊天直接可用 */
    async ensureSession(): Promise<void> {
        this.keepOne = true;
        if (!this.loaded || !this.dir || this.sessions.length || this.creating) {
            return;
        }
        this.creating = this.create(nls.localize('lightningflow/agent/defaultSessionName', 'Session {0}', '1'), 'session-1');
        try {
            await this.creating;
        } finally {
            this.creating = undefined;
        }
    }

    /** 选中的会话就是活跃会话，记进 .ide/state.local.json，下次打开时恢复 */
    select(slug: string): void {
        if (slug !== this.currentSlug) {
            this.currentSlug = slug;
            this.onDidChangeEmitter.fire();
            this.wsSessions.setActive(slug);
        }
    }

    async create(name: string, slugFrom = name): Promise<RequirementsSession | undefined> {
        const dir = this.dir;
        if (!dir) {
            return undefined;
        }
        let slug = requirementsSlug(slugFrom);
        for (let n = 2; this.sessions.some(s => s.slug === slug); n++) {
            slug = `${requirementsSlug(name)}-${n}`;
        }
        const session: RequirementsSession = { slug, uri: dir.resolve(slug + REQUIREMENTS_EXT), doc: emptyRequirements(name) };
        this.sessions = [session, ...this.sessions];
        this.currentSlug = slug;
        await this.write(session);
        this.onDidChangeEmitter.fire();
        this.wsSessions.setActive(slug);
        return session;
    }

    async remove(slug: string): Promise<void> {
        const s = this.sessions.find(x => x.slug === slug);
        if (!s) {
            return;
        }
        for (const uri of [s.uri, s.uri.parent.resolve(`${slug}.md`)]) {
            await this.fileService.delete(uri).catch(() => undefined);
        }
        this.sessions = this.sessions.filter(x => x !== s);
        if (this.currentSlug === slug) {
            this.currentSlug = this.sessions[0]?.slug;
        }
        this.onDidChangeEmitter.fire();
        if (this.keepOne) {
            await this.ensureSession();
        }
    }

    /** 以用户身份往某个聊天会话发一句话（追问建议被点击时用；由 LightningAgent 的聊天部件登记） */
    sendToChat: ((chatSessionId: string, text: string) => void) | undefined;

    /** 聊天会话 id → 需求会话（agent 的工具写到发起这次对话的那个需求会话里，不一定是当前选中的） */
    protected readonly chatLinks = new Map<string, string>();

    linkChat(chatSessionId: string, slug: string | undefined): void {
        if (slug) {
            this.chatLinks.set(chatSessionId, slug);
        }
    }

    slugForChat(chatSessionId: string | undefined): string | undefined {
        const slug = chatSessionId ? this.chatLinks.get(chatSessionId) : undefined;
        return slug && this.sessions.some(s => s.slug === slug) ? slug : this.currentSlug;
    }

    session(slug: string | undefined): RequirementsSession | undefined {
        return this.sessions.find(s => s.slug === slug);
    }

    /** 接受 agent 的提议 */
    async accept(slug: string, id: string): Promise<boolean> {
        const item = this.session(slug)?.doc?.items.find(x => x.id === id);
        if (item && !canConfirm(item)) {
            return false;
        }
        await this.editSession(slug, doc => acceptRequirement(doc, id));
        return true;
    }

    /** 拒绝 agent 的提议：新提的项删掉，改过的项恢复原样 */
    async reject(slug: string, id: string): Promise<void> {
        await this.editSession(slug, doc => rejectRequirement(doc, id));
    }

    get pdkRoot(): string {
        return this.preferences.get<string>(PDK_ROOT_PREF, PDK_ROOT_DEFAULT) || PDK_ROOT_DEFAULT;
    }

    /** PDK 能力表（pdk_list 与 process_propose 的校验共用）：后端按 PDK 根改写 installed */
    listPdks(): Promise<PdkCapability[]> {
        return this.processService.listPdks(this.pdkRoot);
    }

    /** chips.json 里 confirmed.by 记的名字：商业侧给 git 署名，公开版固定中性值（见 process-signer.ts） */
    protected async signedBy(root: string): Promise<string> {
        return resolveProcessSigner(this.signer, root);
    }

    /** agent 提议一颗芯片的工艺：写成 proposed 行；chips.json 不动 */
    async proposeProcess(slug: string, row: ProcessPlanChip): Promise<void> {
        await this.editSession(slug, doc => { doc.process_plan = upsertProcessRow(doc.process_plan, row); });
    }

    /**
     * 用户在需求表里点“确认”：后端 process_commit 原子写 chips.json（行取自磁盘上的需求文件），成功后才把这一行标成 confirmed。
     * 失败返回错误文字，行保持 proposed（不显示“已确认”）。
     */
    async confirmProcess(slug: string, chip: string): Promise<{ ok: true } | { ok: false; error: string }> {
        if (!this.root) {
            return { ok: false, error: 'No workspace is open.' };
        }
        const s = this.session(slug);
        if (!s?.doc?.process_plan?.chips.some(r => r.chip === chip && (r.status === 'proposed' || r.override))) {
            return { ok: false, error: 'This proposal is no longer waiting for confirmation.' };
        }
        const root = backendFsPath(this.root);
        // 提议行在磁盘上的版本才是后端读的依据：先确认写入已落盘
        await this.flushWrites();
        const by = await this.signedBy(root);
        const r = await this.processService.commitProcess({ root, slug, chip, by, pdkRoot: this.pdkRoot });
        if (!r.ok) {
            return r;
        }
        await this.editSession(slug, doc => {
            if (doc.process_plan) {
                doc.process_plan = markConfirmed(doc.process_plan, chip, r.by, r.at);
            }
        });
        return { ok: true };
    }

    /**
     * 用户在界面里给一颗芯片选 PDK（与 Agent 提议并存的另一个入口）：后端 selectProcess 原子写 chips.json（模型没有这个入口）；
     * 成功且有改动后，所有需求会话里同芯片的行与这次选择对账（以最近一次用户动作为准，两者并排可见）。选与当前相同：什么都不改。
     */
    async selectProcess(root: string, chip: string, kind: 'digital' | 'analog' | 'pic', pdk: string, variant: string | null, hybrid?: { required: string[]; confirm: boolean }): Promise<ProcessSelectResult> {
        const by = await this.signedBy(root);
        const r = await this.processService.selectProcess({ root, chip, kind, pdk, variant, by, pdkRoot: this.pdkRoot, required: hybrid?.required, confirmHybrid: hybrid?.confirm });
        if (r.ok && 'changed' in r && r.changed) {
            for (const s of this.sessions.filter(x => x.doc?.process_plan?.chips.some(row => row.chip === chip))) {
                await this.editSession(s.slug, doc => { doc.process_plan = reconcileWithSelection(doc.process_plan, chip, pdk, variant, r.by, r.at); });
            }
        }
        return r;
    }

    /** 用户拒绝一行提议 */
    async rejectProcess(slug: string, chip: string): Promise<void> {
        await this.editSession(slug, doc => { doc.process_plan = removeProposedRow(doc.process_plan, chip); });
    }

    /** 改当前会话并写回；fn 直接改传进来的副本 */
    async edit(fn: (doc: RequirementsDoc) => void): Promise<void> {
        await this.editSession(this.currentSlug, fn);
    }

    async editSession(slug: string | undefined, fn: (doc: RequirementsDoc) => void): Promise<void> {
        const s = this.session(slug);
        if (!s?.doc) {
            return;
        }
        const doc: RequirementsDoc = JSON.parse(JSON.stringify(s.doc));
        fn(doc);
        doc.updated = new Date().toISOString();
        s.doc = doc;
        s.problems = undefined;
        this.onDidChangeEmitter.fire();
        await this.write(s);
    }

    async upsertItem(item: RequirementItem, previousId?: string, slug = this.currentSlug): Promise<void> {
        await this.editSession(slug, doc => upsertRequirement(doc, item, previousId));
    }

    async removeItem(id: string, slug = this.currentSlug): Promise<void> {
        await this.editSession(slug, doc => { doc.items = doc.items.filter(x => x.id !== id); });
    }

    /** 最近一次写盘（editSession 之后等它落盘） */
    protected lastWrite: Promise<void> = Promise.resolve();

    protected async flushWrites(): Promise<void> {
        await this.lastWrite.catch(() => undefined);
    }

    protected write(s: RequirementsSession): Promise<void> {
        const p = this.lastWrite.catch(() => undefined).then(() => this.doWrite(s));
        this.lastWrite = p;
        return p;
    }

    protected async doWrite(s: RequirementsSession): Promise<void> {
        if (!s.doc) {
            return;
        }
        const md = s.uri.parent.resolve(`${s.slug}.md`);
        const keys = [s.uri.toString(), md.toString()];
        keys.forEach(k => this.writing.add(k));
        try {
            await this.fileService.write(s.uri, JSON.stringify(s.doc, undefined, 2) + '\n');
            await this.fileService.write(md, requirementsMarkdown(s.doc));
        } finally {
            // 文件监听的事件晚一点到
            setTimeout(() => keys.forEach(k => this.writing.delete(k)), 1500);
        }
    }
}
