// 把 accel-dse 的 scripts/common/dse-kinds.json（LightningDSE 的 kind 描述，A1 单一来源）逐字节拷成 epda-ui 的快照（读取端对齐见 ）。
// 用法：ACCEL_DSE_ROOT=<accel-dse 检出> npm run sync:dse-kinds            刷新快照
//       ACCEL_DSE_ROOT=<accel-dse 检出> npm run sync:dse-kinds -- --check  只核对，不一致时退出码 1
import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const check = process.argv.includes('--check');
const root = process.env.ACCEL_DSE_ROOT;
if (!root) {
    console.error('set ACCEL_DSE_ROOT to an accel-dse checkout');
    process.exit(2);
}
const src = join(root, 'scripts/common/dse-kinds.json');
if (!existsSync(src)) {
    console.error(`not found: ${src}`);
    process.exit(2);
}
const dst = join(dirname(fileURLToPath(import.meta.url)), '../lightningphi-ext/src/common/dse-kinds.snapshot.json');

if (check) {
    if (!readFileSync(src).equals(readFileSync(dst))) {
        console.error(`dse-kinds drift: snapshot differs from ${src}; run: ACCEL_DSE_ROOT=${root} npm run sync:dse-kinds`);
        process.exit(1);
    }
    console.log(`dse-kinds snapshot in sync with ${src}`);
    process.exit(0);
}

copyFileSync(src, dst);
console.log(`copied ${src} -> ${dst}`);
