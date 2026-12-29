/**
 * Git 署名：设置里的“Git Identity”界面设定提交署名，写入工作区仓库的本地配置（只 user.name / user.email）。
 * 缺省署名在镜像 /etc/gitconfig（sandbox/image/gitconfig），这里的常量与它一致（单测核对）。
 */
export const GIT_IDENTITY_SERVICE_PATH = '/services/lightningflow/git-identity';
export const GitIdentityService = Symbol('GitIdentityService');

export interface GitIdentity { name: string; email: string }

export const DEFAULT_GIT_IDENTITY: GitIdentity = { name: 'LightningPhi User', email: 'user@lightningphi.invalid' };

/** 工作区尚无版本库时，设置里保存的值先存在这一项（工作区设置），初始化仓库后写入 */
export const GIT_IDENTITY_PENDING_PREF = 'lightningflow.git.pendingIdentity';

export interface GitIdentityState {
    /** 工作区里有 .git */
    repo: boolean;
    /** 仓库本地配置里的值（没设为 undefined） */
    local: Partial<GitIdentity>;
    /** 现在提交会用的值（本地 > 用户 > 系统） */
    effective: Partial<GitIdentity>;
}

export interface GitIdentityService {
    get(root: string): Promise<GitIdentityState>;
    /** 有版本库：写入本地配置并返回 applied=true；没有：applied=false，什么也不写（由调用方暂存） */
    set(root: string, identity: GitIdentity): Promise<{ applied: boolean }>;
    /** 恢复缺省：删掉本地配置里的两项 */
    reset(root: string): Promise<void>;
}

const CONTROL = /[\u0000-\u001f\u007f]/;
const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$|^[^\s@<>]+@[^\s@<>.]+$/;

/** 表单与后端共用的校验：返回错误文字，合法为 undefined */
export function validateGitIdentity(name: unknown, email: unknown): string | undefined {
    if (typeof name !== 'string' || typeof email !== 'string') {
        return 'Name and email must be text.';
    }
    const n = name.trim();
    const e = email.trim();
    if (!n) {
        return 'Name must not be empty.';
    }
    if (CONTROL.test(name) || n.length > 128) {
        return 'Name must be one line of at most 128 characters, without control characters.';
    }
    if (/[<>]/.test(n)) {
        return 'Name must not contain < or >.';
    }
    if (!e) {
        return 'Email must not be empty.';
    }
    if (CONTROL.test(email) || e.length > 128 || !EMAIL.test(e)) {
        return 'Email must look like name@example.com (one line, no spaces).';
    }
    return undefined;
}
