import { inject, injectable } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { PreferenceService } from '@theia/core/lib/common/preferences';
import { PreferenceScope } from '@theia/core/lib/common/preferences/preference-scope';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { GIT_IDENTITY_PENDING_PREF, GitIdentity, GitIdentityService, GitIdentityState, validateGitIdentity } from '../../common/git-identity';

type PendingMap = Record<string, GitIdentity>;

/**
 * 设置里“Git 署名”的前端一侧：经后端写当前工作区仓库的本地配置；工作区还没有版本库时，
 * 值按工作区路径暂存在用户设置里，仓库一出现（初始化仓库）就写入。
 */
@injectable()
export class GitIdentityClient implements FrontendApplicationContribution {

    @inject(GitIdentityService)
    protected readonly service!: GitIdentityService;

    @inject(WorkspaceService)
    protected readonly workspace!: WorkspaceService;

    @inject(PreferenceService)
    protected readonly preferences!: PreferenceService;

    @inject(FileService)
    protected readonly files!: FileService;

    onStart(): void {
        this.workspace.ready.then(async () => {
            await this.preferences.ready;
            this.applyPending().catch(() => undefined);
            this.files.onDidFilesChange(e => {
                const root = this.rootPath();
                if (root && e.changes.some(c => c.resource.path.toString().startsWith(`${root}/.git`))) {
                    this.applyPending().catch(() => undefined);
                }
            });
        });
    }

    rootPath(): string | undefined {
        const r = this.workspace.tryGetRoots()[0];
        return r?.resource.path.toString();
    }

    protected pending(): PendingMap {
        // 存成 JSON 文本：对象值的设置在写入时可能与旧值按键合并
        try {
            const v = JSON.parse(this.preferences.get<string>(GIT_IDENTITY_PENDING_PREF, '{}') || '{}');
            return v && typeof v === 'object' && !Array.isArray(v) ? v as PendingMap : {};
        } catch {
            return {};
        }
    }

    protected async setPending(root: string, identity: GitIdentity | undefined): Promise<void> {
        const map = this.pending();
        if (identity) {
            map[root] = identity;
        } else {
            delete map[root];
        }
        await this.preferences.set(GIT_IDENTITY_PENDING_PREF, JSON.stringify(map), PreferenceScope.User);
    }

    pendingFor(root: string): GitIdentity | undefined {
        const p = this.pending()[root];
        return p && !validateGitIdentity(p.name, p.email) ? p : undefined;
    }

    async state(): Promise<(GitIdentityState & { pending?: GitIdentity }) | undefined> {
        const root = this.rootPath();
        if (!root) {
            return undefined;
        }
        return { ...await this.service.get(root), pending: this.pendingFor(root) };
    }

    /** 返回 applied：false 表示还没有版本库，值已暂存 */
    async save(identity: GitIdentity): Promise<{ applied: boolean }> {
        const root = this.rootPath();
        if (!root) {
            throw new Error('Open a workspace folder first.');
        }
        const bad = validateGitIdentity(identity.name, identity.email);
        if (bad) {
            throw new Error(bad);
        }
        const clean = { name: identity.name.trim(), email: identity.email.trim() };
        const r = await this.service.set(root, clean);
        await this.setPending(root, r.applied ? undefined : clean);
        return r;
    }

    async reset(): Promise<void> {
        const root = this.rootPath();
        if (!root) {
            throw new Error('Open a workspace folder first.');
        }
        await this.service.reset(root);
        await this.setPending(root, undefined);
    }

    /** 仓库已在、还有暂存的值：写入并清掉暂存 */
    async applyPending(): Promise<void> {
        const root = this.rootPath();
        const p = root && this.pendingFor(root);
        if (!root || !p) {
            return;
        }
        if ((await this.service.set(root, p)).applied) {
            await this.setPending(root, undefined);
        }
    }
}
