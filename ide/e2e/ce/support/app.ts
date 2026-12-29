import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { BACKEND_MAIN, IDE_ROOT, PLUGINS_DIR, SCRATCH, SIEPIC_PYTHON } from './env';

export interface App {
    readonly url: string;
    readonly port: number;
    /** Theia user-config directory (settings.json lives here). */
    readonly configDir: string;
    readonly workspace: string;
    readonly logFile: string;
    stop(): Promise<void>;
}

export async function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const s = net.createServer();
        s.once('error', reject);
        s.listen(0, '127.0.0.1', () => {
            const port = (s.address() as net.AddressInfo).port;
            s.close(() => resolve(port));
        });
    });
}

export interface AppOptions {
    name: string;
    workspace: string;
    /** Extra environment variables (e.g. PATH without a tool to simulate a missing dependency). */
    env?: Record<string, string | undefined>;
    plugins?: string;
    /** Values merged into the user settings.json before start. */
    settings?: Record<string, unknown>;
}

/** Settings every instance starts with: no git "open parent repository" prompt that would cover clicks when TMPDIR is in a repo. */
const BASE_SETTINGS = { 'git.openRepositoryInParentFolders': 'never' };

export function writeSettings(configDir: string, settings: Record<string, unknown>): void {
    const file = path.join(configDir, 'settings.json');
    const cur = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8') || '{}') : {};
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ ...cur, ...settings }, null, 4));
}

/** Starts one CE backend on a loopback port with its own config directory; resolves when it answers HTTP. */
export async function startApp(opts: AppOptions): Promise<App> {
    const configDir = path.join(SCRATCH, `${opts.name}-config`);
    writeSettings(configDir, { ...BASE_SETTINGS, ...opts.settings });
    const logFile = path.join(SCRATCH, `${opts.name}.log`);
    const log = fs.openSync(logFile, 'w');
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
        const port = await freePort();
        const env: NodeJS.ProcessEnv = {
            ...process.env,
            LF_WORKSPACE: opts.workspace,
            EPDA_SIEPIC_PYTHON: SIEPIC_PYTHON,
            THEIA_CONFIG_DIR: configDir,
            // No open PDK on purpose: the "PDK not installed" paths are part of the CE contract.
            PDK_ROOT: path.join(SCRATCH, 'no-such-pdk'),
            ...opts.env,
        };
        const child = spawn(process.execPath, [BACKEND_MAIN, opts.workspace, '--hostname', '127.0.0.1', '--port', String(port), `--plugins=local-dir:${opts.plugins ?? PLUGINS_DIR}`],
            { cwd: path.join(IDE_ROOT, 'browser-app'), env, stdio: ['ignore', log, log], detached: true });
        let exited = false;
        child.once('exit', () => { exited = true; });
        const url = `http://127.0.0.1:${port}`;
        try {
            await waitHttp(url, child, () => exited);
            return {
                url, port, configDir, workspace: opts.workspace, logFile,
                stop: () => stop(child),
            };
        } catch (e) {
            lastErr = e;
            await stop(child);
        }
    }
    throw new Error(`backend ${opts.name} did not start: ${lastErr}. Log: ${logFile}`);
}

async function waitHttp(url: string, child: ChildProcess, exited: () => boolean): Promise<void> {
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
        if (exited()) {
            throw new Error(`backend exited early (code ${child.exitCode})`);
        }
        try {
            const r = await fetch(url, { signal: AbortSignal.timeout(3000) });
            if (r.ok) {
                return;
            }
        } catch { /* not up yet */ }
        await new Promise(r => setTimeout(r, 250));
    }
    throw new Error('timeout waiting for backend');
}

function stop(child: ChildProcess): Promise<void> {
    return new Promise(resolve => {
        if (child.exitCode !== null || child.signalCode) {
            return resolve();
        }
        // The backend forks plugin hosts and tool processes: signal the whole process group.
        const signal = (sig: NodeJS.Signals) => { try { process.kill(-child.pid!, sig); } catch { /* already gone */ } };
        const t = setTimeout(() => signal('SIGKILL'), 8000);
        child.once('exit', () => { clearTimeout(t); resolve(); });
        signal('SIGTERM');
    });
}
