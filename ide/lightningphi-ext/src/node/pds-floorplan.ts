import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from './tool-backend/process-runner';
import { runnerPython } from './local-exec';
import {
    FLOORPLAN_CHIP_RE, FLOORPLAN_DIR, FloorplanBuildOptions, FloorplanBuildResult, FloorplanDoc, FloorplanReadResult, FloorplanSpec, FloorplanViolation,
} from '../common/pds-floorplan';

/**
 * 光子最小 floorplan 的无 DI 核心：调 accel-dse `pic/common/floorplan.py`（build / check），读写 <root>/floorplan/<chip>.{json,gds}。
 * 校验与几何检查都在后台脚本里，这里只负责：定位脚本、把 spec 写成临时文件、解析退出码与 stderr 的一行 JSON。
 * 脚本位置：LF_FLOORPLAN_SCRIPT，其次 ACCEL_DSE_ROOT/pic/common/floorplan.py，其次工作区的 pic/common/floorplan.py。
 * sandbox 模式（装好的产品）：平台进程被 process-runner 拒绝，调用时报原因，不回落本机。
 */
const WALL_MS = 5 * 60 * 1000;

export function locateFloorplanScript(root: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
    const candidates = [
        env.LF_FLOORPLAN_SCRIPT,
        env.ACCEL_DSE_ROOT ? path.join(env.ACCEL_DSE_ROOT, 'pic', 'common', 'floorplan.py') : undefined,
        path.join(root, 'pic', 'common', 'floorplan.py'),
    ];
    return candidates.find((c): c is string => !!c && fs.existsSync(c));
}

function chipOk(chip: string): boolean {
    return typeof chip === 'string' && FLOORPLAN_CHIP_RE.test(chip);
}

/** 后台脚本写在 stderr 最后的一行 JSON（{error, code, violations}） */
function parseStderr(stderr: string): { error?: string; code?: string; violations?: FloorplanViolation[] } {
    const line = stderr.trim().split('\n').filter(l => l.startsWith('{')).pop();
    if (line) {
        try {
            return JSON.parse(line);
        } catch { /* 落到下面 */ }
    }
    return { error: stderr.trim().split('\n').filter(l => l && !/Warning/.test(l)).pop() };
}

function run(python: string, args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string; denied?: string }> {
    return new Promise(resolve => {
        execFile(python, args, { cwd, maxBuffer: 16 << 20, timeout: WALL_MS }, (err, stdout, stderr) => {
            const code = (err as { code?: unknown } | null)?.code;
            if (err && typeof code !== 'number') {
                resolve({ code: -1, stdout: stdout ?? '', stderr: stderr ?? '', denied: err.message });
            } else {
                resolve({ code: err ? code as number : 0, stdout: stdout ?? '', stderr: stderr ?? '' });
            }
        });
    });
}

export async function readFloorplan(root: string, chip: string): Promise<FloorplanReadResult> {
    if (!chipOk(chip)) {
        return { error: `bad chip name: ${chip}` };
    }
    const file = path.join(root, FLOORPLAN_DIR, `${chip}.json`);
    let text: string;
    try {
        text = await fs.promises.readFile(file, 'utf8');
    } catch {
        return {};
    }
    try {
        const doc = JSON.parse(text) as FloorplanDoc;
        const gds = path.join(root, doc.gds?.file ?? `${FLOORPLAN_DIR}/${chip}.gds`);
        return { doc, gds: fs.existsSync(gds) ? gds : undefined };
    } catch (e) {
        return { error: `${FLOORPLAN_DIR}/${chip}.json: ${e instanceof Error ? e.message : e}` };
    }
}

export async function buildFloorplan(root: string, spec: FloorplanSpec, opts: FloorplanBuildOptions = {}, env: NodeJS.ProcessEnv = process.env): Promise<FloorplanBuildResult> {
    if (!path.isAbsolute(root)) {
        return { error: 'open a workspace first' };
    }
    if (!spec || !chipOk(spec.chip)) {
        return { error: `bad chip name: ${spec?.chip}` };
    }
    const script = locateFloorplanScript(root, env);
    if (!script) {
        return { error: 'The floorplan tool (pic/common/floorplan.py) is not available in this installation.' };
    }
    const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lf-floorplan-'));
    try {
        const specFile = path.join(tmp, 'spec.json');
        await fs.promises.writeFile(specFile, JSON.stringify(spec), { mode: 0o600 });
        const args = [script, 'build', specFile, '--out', root,
            ...(opts.allowViolations ? ['--allow-violations'] : []), ...(opts.drc ? ['--drc'] : []), ...(opts.verify ? ['--verify'] : [])];
        const r = await run(runnerPython(env), args, root);
        if (r.denied) {
            return { error: r.denied };
        }
        if (r.code === 2 || (r.code !== 0 && !r.stdout.trim().startsWith('{'))) {
            const e = parseStderr(r.stderr);
            if (e.code === 'violations') {
                return { violations: e.violations ?? [], error: e.error };
            }
            return { error: e.error ?? `floorplan exited with code ${r.code}` };
        }
        const read = await readFloorplan(root, spec.chip);
        if (!read.doc) {
            return { error: read.error ?? 'The floorplan tool wrote no result.' };
        }
        // --drc / --verify 的退出码非 0 = 该环节失败；结论放在 doc 之外的一行里，不改写 doc 的 checks
        const stage = (want: boolean | undefined, name: string): string | undefined => want
            ? (r.code === 0 ? `${name}: ok` : `${name}: ${r.stderr.trim().split('\n').pop() || `exit ${r.code}`}`) : undefined;
        return { doc: read.doc, gds: read.gds, drc: stage(opts.drc, 'siepic_drc'), verify: stage(opts.verify, 'siepic_verify') };
    } finally {
        await fs.promises.rm(tmp, { recursive: true, force: true });
    }
}

export async function checkFloorplan(root: string, chip: string, env: NodeJS.ProcessEnv = process.env): Promise<FloorplanBuildResult> {
    if (!path.isAbsolute(root) || !chipOk(chip)) {
        return { error: 'bad workspace or chip name' };
    }
    const script = locateFloorplanScript(root, env);
    if (!script) {
        return { error: 'The floorplan tool (pic/common/floorplan.py) is not available in this installation.' };
    }
    const gds = path.join(root, FLOORPLAN_DIR, `${chip}.gds`);
    if (!fs.existsSync(gds)) {
        return { error: `${FLOORPLAN_DIR}/${chip}.gds does not exist; build the floorplan first.` };
    }
    const r = await run(runnerPython(env), [script, 'check', gds], root);
    if (r.denied) {
        return { error: r.denied };
    }
    try {
        const out = JSON.parse(r.stdout) as { ok: boolean; violations: FloorplanViolation[] };
        return { violations: out.violations, gds };
    } catch {
        return { error: parseStderr(r.stderr).error ?? `floorplan check exited with code ${r.code}` };
    }
}
