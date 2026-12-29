import { execFile } from './tool-backend/process-runner';
import { isolationMode } from './tool-backend/mode';
import * as fs from 'fs';
import * as path from 'path';
import { injectable } from '@theia/core/shared/inversify';
import { PhotonicsHealth, PhotonicsHealthTool, ToolInfo, ToolchainService } from '../common/toolchain-protocol';

interface Probe {
    name: string;
    group: ToolInfo['group'];
    cmd: string;
    args: string[];
}

const PROBES: Probe[] = [
    { name: 'verilator', group: 'sim', cmd: 'verilator', args: ['--version'] },
    { name: 'iverilog', group: 'sim', cmd: 'iverilog', args: ['-V'] },
    { name: 'yosys', group: 'synth', cmd: 'yosys', args: ['-V'] },
    { name: 'OpenSTA', group: 'synth', cmd: 'sta', args: ['-version'] },
    { name: 'circt-opt', group: 'compiler', cmd: 'circt-opt', args: ['--version'] },
    { name: 'mlir-opt', group: 'compiler', cmd: 'mlir-opt', args: ['--version'] },
    { name: 'docker', group: 'infra', cmd: 'docker', args: ['--version'] },
];

/** 光子工具链：IDE 的光子 Python 环境里必需的包（gdsfactory femwell sax simphony piel） */
export const PHOTONICS_PACKAGES = ['gdsfactory', 'sax', 'simphony', 'femwell', 'piel'];
export const PHOTONICS_PROBE_TIMEOUT_MS = 5000;
/** health 要起 docker 容器逐个 import，首次比较慢 */
export const PHOTONICS_HEALTH_TIMEOUT_MS = 120_000;
const PHOTONICS_HEALTH_MAX_BUFFER = 4 * 1024 * 1024;

export type ExecFileFn = (cmd: string, args: string[], options: { timeout: number; maxBuffer?: number; cwd?: string }, callback: (err: Error | null, stdout: string, stderr: string) => void) => unknown;

@injectable()
export class ToolchainServiceImpl implements ToolchainService {

    detect(): Promise<ToolInfo[]> {
        return Promise.all(PROBES.map(p => this.probe(p)));
    }

    /** 光子环境的 Python：LF_PHOTONICS_PYTHON，否则沿用 gdsfactory 的 venv（LF_GDSFACTORY_PYTHON 或 vendor/gdsfactory-venv） */
    protected readonly photonicsPython = process.env.LF_PHOTONICS_PYTHON
        ?? process.env.LF_GDSFACTORY_PYTHON
        ?? path.resolve(process.cwd(), '..', 'vendor', 'gdsfactory-venv', 'bin', 'python');

    protected readonly execFileFn: ExecFileFn = execFile as unknown as ExecFileFn;

    detectPhotonics(): Promise<ToolInfo[]> {
        return Promise.all(PHOTONICS_PACKAGES.map(pkg => this.probePackage(pkg)));
    }

    protected readonly healthInFlight = new Map<string, Promise<PhotonicsHealth>>();

    photonicsHealth(workspaceRoot: string | undefined): Promise<PhotonicsHealth> {
        if (isolationMode() === 'sandbox') {
            return Promise.resolve({ available: false, managed: true, ok: false, tools: [] });
        }
        const script = process.env.LF_PHOTONICS_TOOLS
            ?? (workspaceRoot && path.isAbsolute(workspaceRoot) ? path.join(workspaceRoot, 'scripts', 'photonics-tools.sh') : undefined);
        if (!script || !fs.existsSync(script)) {
            return Promise.resolve(unavailable(`photonics-tools.sh not found${script ? ` (${script})` : ' (no workspace)'}`, true));
        }
        // 同一个脚本的 health 在途时复用，避免多个窗口同时起多个容器
        let pending = this.healthInFlight.get(script);
        if (!pending) {
            pending = this.runHealth(script).finally(() => this.healthInFlight.delete(script));
            this.healthInFlight.set(script, pending);
        }
        return pending;
    }

    protected runHealth(script: string): Promise<PhotonicsHealth> {
        return new Promise(resolve => {
            try {
                this.execFileFn('bash', [script, 'health'],
                    { timeout: PHOTONICS_HEALTH_TIMEOUT_MS, maxBuffer: PHOTONICS_HEALTH_MAX_BUFFER, cwd: path.dirname(path.dirname(script)) },
                    (err, stdout, stderr) => {
                        // 环境没建好时脚本退出码非零但 stdout 仍是有效 JSON，所以先解析 stdout，不看退出码
                        const parsed = parsePhotonicsHealth(`${stdout}`);
                        if (parsed) {
                            resolve(parsed);
                            return;
                        }
                        const e = err as (NodeJS.ErrnoException & { killed?: boolean }) | null;
                        if (e?.code === 'ENOENT') {
                            resolve(unavailable('bash not found'));
                        } else if (e?.killed) {
                            resolve(unavailable(`timeout after ${PHOTONICS_HEALTH_TIMEOUT_MS / 1000}s`));
                        } else {
                            const lines = `${stderr}`.split('\n').map(l => l.trim()).filter(l => l.length > 0);
                            resolve(unavailable(lines[lines.length - 1] ?? e?.message ?? 'no output'));
                        }
                    });
            } catch (e) {
                resolve(unavailable(e instanceof Error ? e.message : String(e)));
            }
        });
    }

    protected probePackage(pkg: string): Promise<ToolInfo> {
        const info = (found: boolean, version: string): ToolInfo => ({ name: pkg, group: 'photonics', found, version });
        return new Promise(resolve => {
            try {
                this.execFileFn(this.photonicsPython, ['-c', `import importlib.metadata as m;print(m.version('${pkg}'))`],
                    { timeout: PHOTONICS_PROBE_TIMEOUT_MS }, (err, stdout, stderr) => {
                        if (!err) {
                            const version = `${stdout}`.split('\n').map(l => l.trim()).find(l => l.length > 0);
                            resolve(version ? info(true, version) : info(false, 'no version reported'));
                            return;
                        }
                        const e = err as NodeJS.ErrnoException & { killed?: boolean };
                        if (e.code === 'ENOENT') {
                            resolve(info(false, `python not found (${this.photonicsPython})`));
                        } else if (e.killed) {
                            resolve(info(false, `timeout after ${PHOTONICS_PROBE_TIMEOUT_MS / 1000}s`));
                        } else {
                            // Python 的 traceback 最后一行才是异常本身
                            const lines = `${stderr}`.split('\n').map(l => l.trim()).filter(l => l.length > 0);
                            resolve(info(false, lines[lines.length - 1] ?? e.message));
                        }
                    });
            } catch (e) {
                resolve(info(false, e instanceof Error ? e.message : String(e)));
            }
        });
    }

    protected probe(p: Probe): Promise<ToolInfo> {
        return new Promise(resolve => {
            execFile(p.cmd, p.args, { timeout: 5000 }, (err, stdout, stderr) => {
                const firstLine = `${stdout}${stderr}`.split('\n').map(l => l.trim()).find(l => l.length > 0) ?? '';
                // iverilog -V 在没有输入文件时返回非零，但版本行照样输出
                const found = !(err && (err as NodeJS.ErrnoException).code === 'ENOENT');
                resolve({ name: p.name, group: p.group, found, version: found ? firstLine : 'not in PATH' });
            });
        });
    }
}

function unavailable(error: string, missing = false): PhotonicsHealth {
    return { available: false, ...(missing ? { missing } : {}), ok: false, tools: [], error };
}

const str = (v: unknown): string | null => typeof v === 'string' ? v : null;

/** 解析 photonics-tools.sh health 的 stdout（schema 1）；不是 schema 1 的 JSON 返回 undefined */
export function parsePhotonicsHealth(stdout: string): PhotonicsHealth | undefined {
    let j: any;
    try {
        j = JSON.parse(stdout);
    } catch {
        return undefined;
    }
    if (!j || typeof j !== 'object' || Array.isArray(j)) {
        return undefined;
    }
    if (j.schema !== 1) {
        return unavailable(`unsupported photonics-tools.sh schema: ${JSON.stringify(j.schema)}`);
    }
    const tools: PhotonicsHealthTool[] = (Array.isArray(j.tools) ? j.tools : [])
        .filter((t: any) => t && typeof t.name === 'string')
        .map((t: any): PhotonicsHealthTool => ({
            name: t.name, version: str(t.version), ok: t.ok === true, required: t.required === true, error: str(t.error),
        }));
    const env = j.env && typeof j.env === 'object'
        ? { mode: str(j.env.mode) ?? '', image: str(j.env.image) ?? '', python: str(j.env.python) ?? '' } : undefined;
    const error = str(j.error) ?? undefined;
    return { available: true, ok: j.ok === true, ...(env ? { env } : {}), tools, ...(error ? { error } : {}) };
}
