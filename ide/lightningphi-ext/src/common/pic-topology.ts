/**
 * PIC spec 里光子电路的组合关系：IDE 只画自己认识的拓扑（mzi-mesh）；schema 2 的显式网表（如多通道光链路）读得进来，目前不画。
 * 展开由 pic-spec.ts 按 DSE 导出的 topologies.json 做，这里只放光路的数据结构。
 */
export type MeshArrangement = 'clements' | 'reck';

/** 单元（MZI）内的一个器件实例 */
export interface UnitInstance {
    name: string;
    /** 器件类型（spec cells 里的 type） */
    type: string;
    role: string;
}

export interface MeshMzi {
    id: string;
    /** 所在列（从 0 起） */
    col: number;
    /** 连接的两条波导：i、i+1 */
    mode: number;
}

export interface PicCircuit {
    topology: 'mzi-mesh';
    arrangement: MeshArrangement;
    /** 端口数（N×N） */
    n: number;
    columns: number;
    mzis: MeshMzi[];
    /** MZI 单元的组成（按光路顺序） */
    unit: UnitInstance[];
    /** 输出相位屏：每条波导一个移相器 */
    phaseScreen?: string;
    /** 两端的输入 / 输出耦合器类型（每端 N 个） */
    io?: string;
    /** 每类器件的实例数（由拓扑推出） */
    counts: Record<string, number>;
    /** spec 里有、但拓扑没用到的器件类型 */
    extras: string[];
}
