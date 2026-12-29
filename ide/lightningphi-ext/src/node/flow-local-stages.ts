import { execFile } from './tool-backend/process-runner';
import * as fs from 'fs';
import * as path from 'path';
import {
    LocalStageSpec, MappedStage, PDS_PYTHON_PLACEHOLDER, PDS_SOLVER_PLACEHOLDER, PDS_SPEC, PdsRunFiles, mapPdsRun, taskFromPdsParams, validatePdsTask
} from '../common/flow-local-stages';

export interface PdsPaths {
    python: string;
    solver: string;
}

/** 与 PdsServiceImpl 同一约定：gdsfactory venv 的 python（LF_GDSFACTORY_PYTHON 可覆盖）和仓库根下的 scripts/pds/fdfd_adjoint.py；cwd 是 browser-app/ */
export function defaultPdsPaths(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): PdsPaths {
    return {
        python: env.LF_GDSFACTORY_PYTHON ?? path.resolve(cwd, '..', 'vendor', 'gdsfactory-venv', 'bin', 'python'),
        solver: path.resolve(cwd, '..', 'scripts', 'pds', 'fdfd_adjoint.py'),
    };
}

/** 一个本地环节（描述符 + 怎么在本机读它的状态 / 校验它的任务 / 问求解器它能做什么） */
export interface LocalStageRuntime {
    spec: LocalStageSpec;
    /** 命令里 {pds_python} / {pds_solver} 的值（绝对路径，由调用方加引号） */
    placeholders(): Record<string, string>;
    /** 求解器装了没有（python 与脚本都在） */
    unavailable(): string | undefined;
    /** 求解器 describe 的原样输出（器件范围等）；跑不起来返回 { error } */
    describe(): Promise<unknown>;
    /** 任务不能跑的原因（范围 / 硬上限），没问题 undefined */
    validateTask(task: unknown): string | undefined;
    /** run_stage 的内联 params 能不能变成任务（字段白名单、固定参数、更严的下限，之后同 validateTask）；返回任务或第一条违规 */
    taskFromParams(params: unknown): { task: Record<string, unknown> } | { error: string };
    /** 读环节目录里的运行记录，映射成 stage.json 同形；没有运行记录 undefined */
    readStage(stageDir: string): Promise<MappedStage | undefined>;
}

const DESCRIBE_TIMEOUT_MS = 20_000;
const RECORD_MAX_BYTES = 4 * 1024 * 1024;
const PDS_ARTIFACTS: ReadonlyArray<{ path: string; kind: string }> = [
    { path: 'pds-run.json', kind: 'json' },
    { path: 'iterations.jsonl', kind: 'jsonl' },
    { path: 'task.json', kind: 'json' },
    { path: 'density/final.json', kind: 'json' },
    { path: 'fields/final.json', kind: 'json' },
];

async function readFile(file: string): Promise<{ text: string; mtimeMs: number } | undefined> {
    try {
        const st = await fs.promises.stat(file);
        if (!st.isFile() || st.size > RECORD_MAX_BYTES) {
            return undefined;
        }
        return { text: await fs.promises.readFile(file, 'utf8'), mtimeMs: st.mtimeMs };
    } catch {
        return undefined;
    }
}

export function pdsRuntime(paths: PdsPaths = defaultPdsPaths(), spec: LocalStageSpec = PDS_SPEC): LocalStageRuntime {
    let described: { key: string; value: Promise<unknown> } | undefined;
    const describeOnce = async (): Promise<unknown> => {
        const missing = unavailable();
        if (missing) {
            return { error: missing };
        }
        // 脚本改了（mtime 变）重新问；同一版本只问一次，capabilities 每次调用都要
        const key = `${paths.python}\0${paths.solver}\0${fs.statSync(paths.solver).mtimeMs}`;
        if (!described || described.key !== key) {
            described = {
                key, value: new Promise(resolve => {
                    execFile(paths.python, [paths.solver, 'describe'], { timeout: DESCRIBE_TIMEOUT_MS, maxBuffer: 1 << 20 }, (err, stdout) => {
                        if (err) {
                            described = undefined;
                            return resolve({ error: `solver describe failed: ${err.message}` });
                        }
                        try {
                            resolve(JSON.parse(stdout));
                        } catch {
                            described = undefined;
                            resolve({ error: 'solver describe did not print JSON' });
                        }
                    });
                }),
            };
        }
        return described.value;
    };
    const unavailable = (): string | undefined => {
        if (!fs.existsSync(paths.python)) {
            return `python not found: ${paths.python} (set LF_GDSFACTORY_PYTHON or run \`npm run plugins\`)`;
        }
        return fs.existsSync(paths.solver) ? undefined : `solver script not found: ${paths.solver}`;
    };
    return {
        spec,
        placeholders: () => ({ [PDS_PYTHON_PLACEHOLDER]: paths.python, [PDS_SOLVER_PLACEHOLDER]: paths.solver }),
        unavailable,
        describe: describeOnce,
        validateTask: task => validatePdsTask(task, spec.limits),
        taskFromParams: params => taskFromPdsParams(params, spec.limits),
        async readStage(stageDir: string): Promise<MappedStage | undefined> {
            const files: PdsRunFiles = { record: await readFile(path.join(stageDir, 'pds-run.json')), iterations: await readFile(path.join(stageDir, 'iterations.jsonl')), artifacts: [] };
            if (!files.record) {
                return undefined;
            }
            for (const a of PDS_ARTIFACTS) {
                try {
                    const st = await fs.promises.stat(path.join(stageDir, a.path));
                    if (st.isFile()) {
                        files.artifacts.push({ ...a, mtimeMs: st.mtimeMs, size: st.size });
                    }
                } catch {
                    // 还没有
                }
            }
            return mapPdsRun(files);
        },
    };
}
