import { execFile } from './tool-backend/process-runner';
import * as fs from 'fs';
import * as path from 'path';
import { isolationMode } from './tool-backend/mode';
import { injectable } from '@theia/core/shared/inversify';
import {
    AgentSessionService, SessionFinishStatus, SessionInfo, SessionResult, SessionTarget, SessionWorkspaceStatus,
    isSessionFinishStatus, isSessionName, isSessionTarget, parseSessionList,
} from '../common/agent-session';

export const SESSION_SCRIPT = path.join('scripts', 'common', 'session.py');
const META = '.session.json';
const TIMEOUT_MS = 120_000;

export interface ExecResult { code: number | null; stdout: string; stderr: string; spawnError?: string }
export type ExecFn = (file: string, args: string[], cwd: string) => Promise<ExecResult>;

export const defaultExec: ExecFn = (file, args, cwd) => new Promise(resolve => {
    execFile(file, args, { cwd, timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (!err) {
            resolve({ code: 0, stdout, stderr });
        } else {
            const e = err as NodeJS.ErrnoException & { code?: number | string };
            resolve({ code: typeof e.code === 'number' ? e.code : null, stdout, stderr, spawnError: typeof e.code === 'number' ? undefined : e.message });
        }
    });
});

/** session.py 的错误行形如 "session: <原因>" */
export function cliError(r: ExecResult): string {
    const text = (r.stderr.trim() || r.stdout.trim() || r.spawnError || `exit ${r.code}`).replace(/^session:\s*/, '');
    return r.spawnError && !r.stderr.trim() ? `cannot run ${SESSION_SCRIPT}: ${r.spawnError}` : text;
}

const noRepo = (): string => isolationMode() === 'sandbox'
    ? 'sessions are created and closed by the platform in sandbox mode (the IDE has no session.py); use the platform session controls'
    : `this workspace is not an accel-dse repository (${SESSION_SCRIPT} not found)`;

/** session.py create 因活跃会话数到上限拒绝时的措辞（accel-dse scripts/common/session.py） */
const LIMIT_MARK = '活跃会话已达上限';

export class AgentSessionCore implements AgentSessionService {

    constructor(protected readonly exec: ExecFn = defaultExec, protected readonly env: NodeJS.ProcessEnv = process.env) { }

    /**
     * 工作区是会话工作区时，建会话要用它登记的主仓库（不能把会话自己当主仓库）；.session.json 在但读不出来也是会话，只是不知道主仓库。
     * plain 会话的 .session.json 不登记仓库（用户可写，不可信，也没有 .git）：会话里要 touch / finish / list，主仓库取 ACCEL_PLATFORM_ROOT。
     */
    async status(root: string): Promise<SessionWorkspaceStatus> {
        const text = await fs.promises.readFile(path.join(root, META), 'utf8').catch(() => undefined);
        let session: string | undefined;
        let repo: string | undefined = root;
        if (text !== undefined) {
            session = path.basename(root);
            repo = undefined;
            try {
                const meta = JSON.parse(text) as { name?: unknown; repo?: unknown };
                session = typeof meta.name === 'string' ? meta.name : session;
                repo = typeof meta.repo === 'string' && meta.repo ? meta.repo : undefined;
            } catch {
                // 读不出来：保持 session、repo 缺省
            }
        }
        if (isolationMode() === 'sandbox') {
            // S 里没有平台仓库和 session.py；建 / 收尾会话由控制面 broker 负责（设计 §3.7，R1），这里只报当前工作区是不是会话
            return { repo: undefined, session };
        }
        if (session !== undefined && repo === undefined && this.env.ACCEL_PLATFORM_ROOT) {
            repo = this.env.ACCEL_PLATFORM_ROOT;
        }
        const hasScript = repo !== undefined && await fs.promises.stat(path.join(repo, SESSION_SCRIPT)).then(s => s.isFile(), () => false);
        return { repo: hasScript ? repo : undefined, session };
    }

    async create(root: string, target: SessionTarget): Promise<SessionResult<{ path: string }>> {
        if (!isSessionTarget(target)) {
            return { ok: false, error: `unknown target ${String(target)}` };
        }
        const repo = (await this.status(root)).repo;
        if (!repo) {
            return { ok: false, error: noRepo() };
        }
        const r = await this.exec('python3', [path.join(repo, SESSION_SCRIPT), 'create', '--kind', 'plain', '--target', target, '--repo', repo], repo);
        const created = r.stdout.split('\n').map(l => l.trim()).filter(Boolean).pop();
        if (r.code === 0 && created) {
            return { ok: true, path: created };
        }
        const error = cliError(r);
        return error.includes(LIMIT_MARK) ? { ok: false, error, limit: true } : { ok: false, error };
    }

    async touch(root: string, name: string): Promise<SessionResult<{}>> {
        return this.run(root, name, 'touch', []);
    }

    async finish(root: string, name: string, status: SessionFinishStatus): Promise<SessionResult<{}>> {
        if (!isSessionFinishStatus(status)) {
            return { ok: false, error: `unknown status ${String(status)}` };
        }
        return this.run(root, name, 'finish', [status]);
    }

    protected async run(root: string, name: string, cmd: 'touch' | 'finish', rest: string[]): Promise<SessionResult<{}>> {
        if (!isSessionName(name)) {
            return { ok: false, error: `invalid session name ${JSON.stringify(name)}` };
        }
        const repo = (await this.status(root)).repo;
        if (!repo) {
            return { ok: false, error: noRepo() };
        }
        const r = await this.exec('python3', [path.join(repo, SESSION_SCRIPT), cmd, name, ...rest], repo);
        return r.code === 0 ? { ok: true } : { ok: false, error: cliError(r) };
    }

    async list(root: string): Promise<SessionResult<{ sessions: SessionInfo[] }>> {
        const repo = (await this.status(root)).repo;
        if (!repo) {
            return { ok: false, error: noRepo() };
        }
        const r = await this.exec('python3', [path.join(repo, SESSION_SCRIPT), 'list', '--json'], repo);
        if (r.code !== 0) {
            return { ok: false, error: cliError(r) };
        }
        let raw: unknown;
        try {
            raw = JSON.parse(r.stdout);
        } catch {
            return { ok: false, error: 'session.py list --json did not return valid JSON' };
        }
        const sessions = parseSessionList(raw);
        return sessions ? { ok: true, sessions } : { ok: false, error: 'session.py list --json did not return a list' };
    }
}

@injectable()
export class AgentSessionServiceImpl implements AgentSessionService {

    protected readonly core = new AgentSessionCore();

    status(root: string): Promise<SessionWorkspaceStatus> {
        return this.core.status(root);
    }

    create(root: string, target: SessionTarget): Promise<SessionResult<{ path: string }>> {
        return this.core.create(root, target);
    }

    list(root: string): Promise<SessionResult<{ sessions: SessionInfo[] }>> {
        return this.core.list(root);
    }

    touch(root: string, name: string): Promise<SessionResult<{}>> {
        return this.core.touch(root, name);
    }

    finish(root: string, name: string, status: SessionFinishStatus): Promise<SessionResult<{}>> {
        return this.core.finish(root, name, status);
    }
}
