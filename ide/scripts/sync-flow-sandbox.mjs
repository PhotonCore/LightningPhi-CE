// sandbox 模式的环节注册表快照：S 里没有 scripts/common/flow-stages.json，注册表随构建产物带一份。
// 内容 = accel-dse 注册表里 tools.sock 的 driver 工具（scripts/common/sandbox/tool_manifest.json 的 class=driver 项）对应的环节，
// 保留 params_schema / inputs / outputs / requires / envs（去掉 description），command 换成占位（平台命令不进 S；占位里仍带 {run}，注册表校验要求）。
// 用法：ACCEL_DSE_ROOT=<accel-dse 检出> npm run sync:flow-sandbox            刷新快照
//       ACCEL_DSE_ROOT=<accel-dse 检出> npm run sync:flow-sandbox -- --check  只核对，不一致时退出码 1
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const check = process.argv.includes('--check');
const root = process.env.ACCEL_DSE_ROOT;
if (!root) {
    console.error('set ACCEL_DSE_ROOT to an accel-dse checkout');
    process.exit(2);
}
const dst = join(dirname(fileURLToPath(import.meta.url)), '../lightningphi-ext/src/common/flow-stages-sandbox.snapshot.json');
const regFile = join(root, 'scripts/common/flow-stages.json');
const manFile = join(root, 'scripts/common/sandbox/tool_manifest.json');
for (const f of [regFile, manFile]) {
    if (!existsSync(f)) {
        console.error(`not found: ${f}`);
        process.exit(2);
    }
}
const reg = JSON.parse(readFileSync(regFile, 'utf8'));
const man = JSON.parse(readFileSync(manFile, 'utf8'));
// 装好的产品里数字环节只有序列发生器这一个目标（accel-dse 的 tool_image_run.installed_doc 同一规则）：
// CNN / TPU 目标不进表单。缺省值就是它（flow.py 在装机模式下缺省取它）。
const SEQ_TARGET = 'seq/drv-stagger';
function installedTarget(s) {
    const t = s.params_schema?.params?.target;
    if (s.domain !== 'digital' || !t?.enum?.includes(SEQ_TARGET)) {
        return s;
    }
    const target = { ...t, enum: [SEQ_TARGET], description: '驱动错开上电序列发生器；CNN / TPU 目标暂不支持。' };
    const params = { ...s.params_schema.params, target };
    if (params.link) {
        // 服务端收整份链路配置；数字环节只读通道数，表单只给 grid
        params.link = { ...params.link, properties: { grid: params.link.properties.grid } };
    }
    return { ...s, params_schema: { ...s.params_schema, params } };
}
// 装好的产品里服务端一律拒绝的环节（accel-dse 的 tool_image_run.NOT_IN_INSTALL：epda-tool-orfs 镜像，M2 接上后删掉这一项）：不进界面
const NOT_INSTALLED = new Set(['synth', 'place', 'power']);
const exposed = new Set(Object.values(man.tools).filter(t => t.class === 'driver' && !NOT_INSTALLED.has(t.stage)).map(t => t.stage));
const stages = reg.stages.filter(s => exposed.has(s.id)).map(s => {
    // 注册表里不在 sandbox 清单里的上游环节：requires 去掉，免得界面等一个永远不会出现的环节
    const requires = (s.requires ?? []).filter(r => exposed.has(r));
    return { ...installedTarget(s), requires, command: `tools.sock ${s.id} {run}` };
});
const missing = [...exposed].filter(id => !stages.some(s => s.id === id));
if (missing.length) {
    console.error(`tool_manifest.json lists driver stages the registry does not have: ${missing.join(', ')}`);
    process.exit(2);
}
// envs 的 description 讲平台内部（镜像、后端），S 里不放；UI 只用 label / backend / approval / image_role
const envs = Object.fromEntries(Object.entries(reg.envs ?? {}).map(([k, { description: _d, ...e }]) => [k, e]));
const want = `${JSON.stringify({ ...reg, ...reg.envs ? { envs } : {}, stages }, null, 1)}\n`;
if (check) {
    if (!existsSync(dst) || readFileSync(dst, 'utf8') !== want) {
        console.error(`flow-sandbox drift: ${dst} differs from ${regFile} + ${manFile}; run: ACCEL_DSE_ROOT=${root} npm run sync:flow-sandbox`);
        process.exit(1);
    }
} else {
    writeFileSync(dst, want);
    console.log(`wrote ${dst} (${stages.length} stages: ${stages.map(s => s.id).join(', ')})`);
}
