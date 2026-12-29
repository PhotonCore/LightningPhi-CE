/**
 * 读 out/runs/<run>/<环节>/stage.json（契约见 mlir-accel-dse-v2 docs/mlir/03-layout.md §11.4）。纯函数加一个文件系统接口，不依赖 Theia，便于单测。
 * 环节 id 就是运行目录下的子目录名，不预设集合。读取方不改写 stage.json。
 */
import { RunStages, StageRead, parseStageJson } from '../../common/run-stage';

/** 读取用到的三个文件系统操作；FileService 的适配在 run-stage-model.ts */
export interface RunFs {
    /** 子目录名；目录不存在时返回空数组 */
    listDirs(dir: string): Promise<string[]>;
    /** 文本；文件不存在时返回 undefined */
    readText(path: string): Promise<string | undefined>;
    /** 修改时间（ms）；文件不存在时返回 undefined */
    mtimeMs(path: string): Promise<number | undefined>;
}

export const RUNS_DIR = 'out/runs';

/** 只读最近这么多个运行的 stage.json（按 stage.json 的修改时间取最近，不看目录名：--run 手填的名字不一定以日期开头） */
export const MAX_RUNS_SCANNED = 20;

export interface RunStageLoad {
    /** 运行 id（目录名）→ 该运行各环节的 stage.json；只含至少有一个环节有 stage.json 的运行，按最近活动由新到旧（Map 的插入顺序） */
    runs: Map<string, RunStages>;
    /** 有 stage.json、但超出 MAX_RUNS_SCANNED 而没有读的运行个数 */
    hidden: number;
}

export const emptyLoad = (): RunStageLoad => ({ runs: new Map(), hidden: 0 });

/** 运行目录下有 stage.json 的环节（id 与 stage.json 的修改时间）；stat 失败的环节按没有处理 */
async function stagesPresent(fs: RunFs, runDir: string): Promise<Array<{ id: string; mtime: number }>> {
    const ids = await fs.listDirs(runDir).catch((): string[] => []);
    const times = await Promise.all(ids.map(id => fs.mtimeMs(`${runDir}/${id}/stage.json`).catch((): undefined => undefined)));
    return ids.flatMap((id, i) => times[i] === undefined ? [] : [{ id, mtime: times[i]! }]);
}

/** 读各环节的 stage.json；读取失败的环节按没有处理。环节按 id 排序 */
async function readStages(fs: RunFs, runDir: string, ids: string[]): Promise<RunStages> {
    const reads = await Promise.all(ids.map(async (id): Promise<[string, StageRead] | undefined> => {
        const text = await fs.readText(`${runDir}/${id}/stage.json`).catch((): undefined => undefined);
        return text === undefined ? undefined : [id, parseStageJson(text)];
    }));
    const stages: RunStages = {};
    for (const entry of reads.filter((e): e is [string, StageRead] => !!e).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
        stages[entry[0]] = entry[1];
    }
    return stages;
}

/**
 * 读 out/runs 下修改时间最近的 MAX_RUNS_SCANNED 个运行的各环节；pinned 是界面选中的运行，排在 20 个之外也读它。
 * 先对每个运行只列一次子目录、对每个环节只 stat 一个 stage.json（便宜，且没有 stage.json 的目录就此排除），排序截断后才读文件；
 * 写入方每次心跳都会改写 stage.json，所以最近修改 = 最近活动，与目录怎么命名无关。
 * prefer 是调用方关心的环节 id：至少有一个这类环节的运行先占名额，剩下的名额再给其余运行，
 * 这样关心特定环节的视图不会被更新的、别的环节的运行挤掉；返回的顺序仍按最近活动
 */
export async function loadRunStages(fs: RunFs, root: string, pinned?: string, prefer?: readonly string[]): Promise<RunStageLoad> {
    const parent = `${root}/${RUNS_DIR}`;
    const names = await fs.listDirs(parent).catch((): string[] => []);
    const found = await Promise.all(names.map(async name => {
        const present = await stagesPresent(fs, `${parent}/${name}`);
        return { name, present, mtime: present.length ? Math.max(...present.map(p => p.mtime)) : undefined };
    }));
    const ranked = found
        .filter((r): r is typeof r & { mtime: number } => r.mtime !== undefined)
        .sort((a, b) => b.mtime - a.mtime || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
    const preferred = prefer ? ranked.filter(r => r.present.some(p => prefer.includes(p.id))).slice(0, MAX_RUNS_SCANNED) : [];
    const chosen = new Set(preferred);
    for (const r of ranked) {
        if (chosen.size >= MAX_RUNS_SCANNED) {
            break;
        }
        chosen.add(r);
    }
    const keep = ranked.filter(r => chosen.has(r));
    const extra = pinned && !keep.some(r => r.name === pinned) ? ranked.find(r => r.name === pinned) : undefined;
    if (extra) {
        keep.push(extra);
    }
    const stages = await Promise.all(keep.map(r => readStages(fs, `${parent}/${r.name}`, r.present.map(p => p.id))));
    const load = emptyLoad();
    load.hidden = ranked.length - keep.length;
    keep.forEach((r, i) => Object.keys(stages[i]).length && load.runs.set(r.name, stages[i]));
    return load;
}
