// 把 accel-dse 的环节输入 / 输出登记（scripts/common/flow-stages.json 去掉 params_schema / command）与 preflight 真值表
// （test/common/flow_preflight_truth.json）拷成 epda-ui 的快照：TS 侧 satisfied 与 Python 侧 flow_stages.satisfied 共用同一份夹具。
// 用法：ACCEL_DSE_ROOT=<accel-dse 检出> npm run sync:flow-io            刷新快照
//       ACCEL_DSE_ROOT=<accel-dse 检出> npm run sync:flow-io -- --check  只核对，不一致时退出码 1
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const check = process.argv.includes('--check');
const root = process.env.ACCEL_DSE_ROOT;
if (!root) {
    console.error('set ACCEL_DSE_ROOT to an accel-dse checkout');
    process.exit(2);
}
const here = join(dirname(fileURLToPath(import.meta.url)), '../lightningphi-ext/src/common');
const FILES = [
    { src: join(root, 'scripts/common/flow-stages.json'), dst: join(here, 'flow-stages-io.snapshot.json'), map: trimRegistry },
    { src: join(root, 'test/common/flow_preflight_truth.json'), dst: join(here, 'flow-preflight-truth.snapshot.json'), map: text => text },
];

function trimRegistry(text) {
    const doc = JSON.parse(text);
    doc.stages = doc.stages.map(({ params_schema: _p, command: _c, ...s }) => ({ ...s, command: 'x {run}' }));
    return `${JSON.stringify(doc, null, 1)}\n`;
}

let drift = false;
for (const f of FILES) {
    if (!existsSync(f.src)) {
        console.error(`not found: ${f.src}`);
        process.exit(2);
    }
    const want = f.map(readFileSync(f.src, 'utf8'));
    if (check) {
        if (!existsSync(f.dst) || readFileSync(f.dst, 'utf8') !== want) {
            console.error(`flow-io drift: ${f.dst} differs from ${f.src}; run: ACCEL_DSE_ROOT=${root} npm run sync:flow-io`);
            drift = true;
        }
    } else {
        writeFileSync(f.dst, want);
        console.log(`wrote ${f.dst}`);
    }
}
process.exit(drift ? 1 : 0);
