import * as fs from 'fs';
import * as path from 'path';
import { injectable } from '@theia/core/shared/inversify';
import { GitIdentity, GitIdentityService, GitIdentityState, validateGitIdentity } from '../common/git-identity';
import { GitIdentityKey, GitIdentityOp, GitIdentityResult, gitIdentity } from './tool-backend/process-runner';

export type GitRun = (root: string, op: GitIdentityOp) => Promise<GitIdentityResult>;

/** 工作区仓库本地配置里的 user.name / user.email；git 调用走 process-runner 的固定参数（不接受任意命令） */
@injectable()
export class GitIdentityServiceImpl implements GitIdentityService {

    constructor(protected readonly run: GitRun = gitIdentity) { }

    protected checkRoot(root: string): void {
        if (typeof root !== 'string' || !path.isAbsolute(root) || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
            throw new Error('git identity: the workspace folder does not exist');
        }
    }

    protected hasRepo(root: string): boolean {
        return fs.existsSync(path.join(root, '.git'));
    }

    protected async read(root: string, key: GitIdentityKey, scope: 'local' | 'effective'): Promise<string | undefined> {
        const r = await this.run(root, { op: 'get', key, scope });
        const v = r.code === 0 ? r.stdout.replace(/\r?\n$/, '') : '';
        return v || undefined;
    }

    async get(root: string): Promise<GitIdentityState> {
        this.checkRoot(root);
        const repo = this.hasRepo(root);
        const pick = async (scope: 'local' | 'effective'): Promise<Partial<GitIdentity>> => {
            const out: Partial<GitIdentity> = {};
            const name = await this.read(root, 'user.name', scope);
            const email = await this.read(root, 'user.email', scope);
            if (name) { out.name = name; }
            if (email) { out.email = email; }
            return out;
        };
        return { repo, local: repo ? await pick('local') : {}, effective: await pick('effective') };
    }

    async set(root: string, identity: GitIdentity): Promise<{ applied: boolean }> {
        this.checkRoot(root);
        const bad = validateGitIdentity(identity?.name, identity?.email);
        if (bad) {
            throw new Error(bad);
        }
        if (!this.hasRepo(root)) {
            return { applied: false };
        }
        for (const [key, value] of [['user.name', identity.name.trim()], ['user.email', identity.email.trim()]] as const) {
            const r = await this.run(root, { op: 'set', key, value });
            if (r.code !== 0) {
                throw new Error(`git identity: could not write ${key} (git exit ${r.code})`);
            }
        }
        return { applied: true };
    }

    async reset(root: string): Promise<void> {
        this.checkRoot(root);
        if (!this.hasRepo(root)) {
            return;
        }
        for (const key of ['user.name', 'user.email'] as const) {
            const r = await this.run(root, { op: 'unset', key });
            // 5 = 本来就没设
            if (r.code !== 0 && r.code !== 5) {
                throw new Error(`git identity: could not remove ${key} (git exit ${r.code})`);
            }
        }
    }
}
