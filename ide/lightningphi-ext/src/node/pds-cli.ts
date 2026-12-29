#!/usr/bin/env node
import * as fs from 'fs';
import * as path from 'path';
import { GdsfactoryRunner } from './gdsfactory-runner';
import { DEVICE_NAME, GfBuilder, buildParametric } from './pds-core';
import { PdsTask } from '../common/pds-protocol';

/**
 * LightningPDS 命令行（社区版）：文件进、文件出，不依赖 Theia。
 * 只支持 gdsfactory 参数化后端；其它方法报 not-implemented，不给假结果。
 */
export const EXIT = { ok: 0, failed: 1, unavailable: 2, notImplemented: 3, usage: 64 } as const;

export const HELP = `Usage:
  pds-cli build <task.json> --out <dir> [--python <path>] [--script <path>]
  pds-cli solvers [--python <path>] [--script <path>]
  pds-cli --help

build   Read a PDS task (JSON) and generate the layout with the gdsfactory parametric backend.
        The task is one object with "device", "method": "parametric", "template" and "params",
        or {"tasks": [ ... ]} with several of them.
        Writes <dir>/<device>/<device>.gds (+ .lyp, .json) and <dir>/result.json.
solvers List solver backends and their state (only "gdsfactory" can run in this edition).

Environment: LF_GDSFACTORY_PYTHON (Python with gdsfactory), LF_GDSFACTORY_SCRIPT (gf_lib.py).

Exit codes:
  0   success
  1   task or build failed
  2   a required dependency is missing (gdsfactory Python / helper script); nothing was generated
  3   the task needs a backend that is not implemented in this edition
  64  bad command line or task file`;

export interface CliIo {
    out(text: string): void;
    err(text: string): void;
}

interface Args {
    cmd?: string;
    file?: string;
    out?: string;
    python?: string;
    script?: string;
    help: boolean;
    bad?: string;
}

function parseArgs(argv: string[]): Args {
    const a: Args = { help: false };
    const rest: string[] = [];
    for (let i = 0; i < argv.length; i++) {
        const v = argv[i];
        if (v === '--help' || v === '-h') {
            a.help = true;
        } else if (v === '--out' || v === '--python' || v === '--script') {
            const val = argv[++i];
            if (val === undefined) {
                a.bad = `${v} needs a value`;
            } else {
                a[v.slice(2) as 'out' | 'python' | 'script'] = val;
            }
        } else if (v.startsWith('-')) {
            a.bad = `unknown option ${v}`;
        } else {
            rest.push(v);
        }
    }
    [a.cmd, a.file] = rest;
    if (rest.length > 2) {
        a.bad = `unexpected argument ${rest[2]}`;
    }
    return a;
}

interface TaskOutcome {
    device: string;
    status: 'ok' | 'failed' | 'not-implemented' | 'unavailable';
    error?: string;
    gds?: string;
    lyp?: string;
    meta?: string;
    bbox?: [number, number];
    ports?: unknown;
}

/** 缺依赖的报错特征（gdsfactory 没装、解释器缺失等） */
const MISSING_DEP = /No module named|ModuleNotFoundError|gdsfactory Python interpreter not found|helper script not found/;

export async function runCli(argv: string[], io: CliIo, gfOverride?: GfBuilder & { missing?(): string[] }): Promise<number> {
    const args = parseArgs(argv);
    if (args.help || !args.cmd) {
        (args.help ? io.out : io.err).call(io, HELP + '\n');
        return args.help ? EXIT.ok : EXIT.usage;
    }
    if (args.bad) {
        io.err(`error: ${args.bad}\n`);
        return EXIT.usage;
    }
    const runner = gfOverride ?? new GdsfactoryRunner({ python: args.python, script: args.script });
    if (args.cmd === 'solvers') {
        const miss = runner.missing?.() ?? [];
        io.out(JSON.stringify([
            { id: 'gdsfactory', methods: ['parametric'], state: miss.length ? 'unavailable' : 'ready', ...(miss.length ? { missing: miss } : {}) },
        ], undefined, 2) + '\n');
        return EXIT.ok;
    }
    if (args.cmd !== 'build') {
        io.err(`error: unknown command ${args.cmd}\n`);
        return EXIT.usage;
    }
    if (!args.file || !args.out) {
        io.err('error: build needs <task.json> and --out <dir>\n');
        return EXIT.usage;
    }
    let tasks: PdsTask[];
    try {
        const raw = JSON.parse(await fs.promises.readFile(args.file, 'utf8')) as unknown;
        const list = raw && typeof raw === 'object' && Array.isArray((raw as { tasks?: unknown }).tasks) ? (raw as { tasks: unknown[] }).tasks : [raw];
        if (!list.length) {
            throw new Error('no tasks');
        }
        for (const t of list) {
            const d = (t as PdsTask | null)?.device;
            if (!t || typeof t !== 'object' || typeof d !== 'string' || !DEVICE_NAME.test(d)) {
                throw new Error(`each task needs a valid "device" name (got ${JSON.stringify(d)})`);
            }
        }
        tasks = list as PdsTask[];
    } catch (e) {
        io.err(`error: cannot read task file ${args.file}: ${e instanceof Error ? e.message : e}\n`);
        return EXIT.usage;
    }
    const outRoot = path.resolve(args.out);
    await fs.promises.mkdir(outRoot, { recursive: true });
    const outcomes: TaskOutcome[] = [];
    for (const task of tasks) {
        if (task.method !== 'parametric') {
            outcomes.push({ device: task.device, status: 'not-implemented', error: `method "${task.method}" is not implemented in this edition; only "parametric" (gdsfactory) is supported` });
            continue;
        }
        const miss = runner.missing?.() ?? [];
        if (miss.length) {
            outcomes.push({ device: task.device, status: 'unavailable', error: `missing dependency: ${miss.join('; ')}` });
            continue;
        }
        const dir = path.join(outRoot, task.device);
        await fs.promises.mkdir(dir, { recursive: true });
        const r = await buildParametric(runner, task, dir);
        if (r.error || !r.result) {
            outcomes.push({ device: task.device, status: MISSING_DEP.test(r.error ?? '') ? 'unavailable' : 'failed', error: r.error ?? 'no result' });
        } else {
            outcomes.push({ device: task.device, status: 'ok', gds: r.result.gds, lyp: r.result.lyp, meta: path.join(dir, `${task.device}.json`), bbox: r.result.bbox, ports: r.result.ports });
        }
    }
    const has = (s: TaskOutcome['status']) => outcomes.some(o => o.status === s);
    // 优先级：缺依赖 > 未实现 > 失败
    const status = has('unavailable') ? 'unavailable' : has('not-implemented') ? 'not-implemented' : has('failed') ? 'failed' : 'ok';
    await fs.promises.writeFile(path.join(outRoot, 'result.json'), JSON.stringify({ status, tasks: outcomes }, undefined, 2) + '\n');
    for (const o of outcomes) {
        if (o.status === 'ok') {
            io.out(`${o.device}: ok -> ${o.gds}\n`);
        } else {
            io.err(`${o.device}: ${o.status}: ${o.error}\n`);
        }
    }
    return status === 'ok' ? EXIT.ok : status === 'unavailable' ? EXIT.unavailable : status === 'not-implemented' ? EXIT.notImplemented : EXIT.failed;
}

if (require.main === module) {
    runCli(process.argv.slice(2), { out: s => process.stdout.write(s), err: s => process.stderr.write(s) })
        .then(code => { process.exitCode = code; });
}
