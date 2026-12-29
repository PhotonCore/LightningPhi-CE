// 把 accel-dse 的需求键映射表（agentic_req_map.json，单一来源）生成成 epda-ui 的快照。
// 用法：ACCEL_DSE_ROOT=<accel-dse 检出> npm run sync:req-map            刷新快照
//       ACCEL_DSE_ROOT=<accel-dse 检出> npm run sync:req-map -- --check  只核对，不一致时退出码 1
// 生成两份：
//   photonic-req-map.snapshot.json       基础快照：只含器件级的最小键集（BASE_KEYS）与用到的单位表，不含指标名 / 评分说明（metric、note、doc 等）；
//   photonic-req-map.full.snapshot.json  完整快照（逐字节同源）：只在商业侧文件在场时才写（见 PRO_MARKER），公开导出树里没有那个文件，所以只会得到基础快照。
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const check = process.argv.includes('--check');
const root = process.env.ACCEL_DSE_ROOT;
if (!root) {
    console.error('set ACCEL_DSE_ROOT to an accel-dse checkout');
    process.exit(2);
}
const src = join(root, 'scripts/common/photonics/design_task/agentic_req_map.json');
if (!existsSync(src)) {
    console.error(`not found: ${src}`);
    process.exit(2);
}
const ext = join(dirname(fileURLToPath(import.meta.url)), '../lightningphi-ext/src');
const baseDst = join(ext, 'common/photonic-req-map.snapshot.json');
const fullDst = join(ext, 'common/photonic-req-map.full.snapshot.json');
const PRO_MARKER = join(ext, 'browser/lightningphi-pro-frontend-module.ts');
const hasPro = existsSync(PRO_MARKER);

/** 基础侧认的键：器件级（EPDA 需求表里的 photonic 组），其余链路级键只在完整快照里 */
const BASE_KEYS = ['wavelength_nm', 'insertion_loss_db', 'crosstalk_db', 'bandwidth_nm', 'port_count', 'waveguide_width_nm', 'waveguide_length_um'];
/** 基础快照里每个键保留的字段（没有 metric / metric_by_modulation / target_op / transform / round / note） */
const KEY_FIELDS = ['role', 'type', 'op', 'unit_set', 'unit', 'values', 'aliases', 'terms'];

function baseSnapshot(full) {
    const keys = {};
    for (const id of BASE_KEYS) {
        const k = full.keys[id];
        if (!k) {
            throw new Error(`the key map has no key ${id}`);
        }
        keys[id] = Object.fromEntries(KEY_FIELDS.filter(f => f in k).map(f => [f, k[f]]));
    }
    const sets = new Set(Object.values(keys).map(k => k.unit_set ?? 'none'));
    const units = Object.fromEntries(Object.entries(full.units).filter(([name]) => sets.has(name)));
    return `${JSON.stringify({ schema: full.schema, units, keys }, null, 2)}\n`;
}

const fullText = readFileSync(src, 'utf8');
const baseText = baseSnapshot(JSON.parse(fullText));

if (check) {
    const drift = [];
    if (!existsSync(baseDst) || readFileSync(baseDst, 'utf8') !== baseText) {
        drift.push(baseDst);
    }
    if (hasPro && (!existsSync(fullDst) || !readFileSync(src).equals(readFileSync(fullDst)))) {
        drift.push(fullDst);
    }
    if (drift.length) {
        console.error(`req-map drift: ${drift.join(', ')} differ from ${src}; run: ACCEL_DSE_ROOT=${root} npm run sync:req-map`);
        process.exit(1);
    }
    console.log(`req-map snapshots in sync with ${src}`);
    process.exit(0);
}

writeFileSync(baseDst, baseText);
console.log(`wrote ${baseDst} (${BASE_KEYS.length} keys)`);
if (hasPro) {
    copyFileSync(src, fullDst);
    console.log(`copied ${src} -> ${fullDst}`);
}
