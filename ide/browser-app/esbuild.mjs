/**
 * Theia esbuild 构建入口（theia build 缺省生成的内容 + 一处定制）。文件名里的 gen-esbuild 字样保证 theia build 不会覆盖它。
 * 定制：EPDA_S_BUILD=1（会话沙箱 S 镜像，sandbox/image/Dockerfile.s）时，前端把 __EPDA_S_BUILD__ 定义成 true；
 * 环境变量 EPDA_DESIGN_ISSUE_BASE（设计仓库 issue 页的地址前缀）在非 S 构建里定义成 __EPDA_DESIGN_ISSUE_BASE__，
 * 没设就没有 issue 链接（lightningphi-ext/src/browser/architect/design-issue-link.ts）；其余构建与缺省一致。
 */
import { browserOptions, watch } from './gen-esbuild.browser.mjs';
import { nodeOptions } from './gen-esbuild.node.mjs';
import esbuild from 'esbuild';

const sandboxBuild = process.env.EPDA_S_BUILD === '1';
const issueBase = !sandboxBuild && process.env.EPDA_DESIGN_ISSUE_BASE ? process.env.EPDA_DESIGN_ISSUE_BASE.replace(/\/+$/, '') : undefined;
const browserOpts = {
    ...browserOptions,
    define: {
        ...browserOptions.define,
        ...(sandboxBuild ? { __EPDA_S_BUILD__: 'true' } : {}),
        __EPDA_DESIGN_ISSUE_BASE__: issueBase ? JSON.stringify(issueBase) : 'undefined',
    },
};

const browserContext = await esbuild.context(browserOpts);
const nodeContext = await esbuild.context(nodeOptions);

if (watch) {
    await Promise.all([
        browserContext.watch(),
        nodeContext.watch(),
    ]);
} else {
    try {
        await browserContext.rebuild();
        await browserContext.dispose();
        await nodeContext.rebuild();
        await nodeContext.dispose();
    } catch {
        process.exit(1);
    }
}
