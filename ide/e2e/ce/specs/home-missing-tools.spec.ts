import * as path from 'path';
import { App, startApp } from '../support/app';
import { SCRATCH, makeWorkspace } from '../support/env';
import { covers, expect, openIde, test } from '../support/fixtures';
import { ExampleId, generate, tid } from '../support/home';
import { pathWithout } from '../support/tools';

/**
 * An example must say which dependency is missing instead of failing silently. Each test starts its own backend whose PATH
 * lacks one tool (a symlink farm of the real PATH without it), so nothing on the machine is touched.
 */
const CASES: Array<{ tool: string[]; example: ExampleId; stage: string; mention: RegExp }> = [
    { tool: ['ngspice'], example: 'analog', stage: 'amplifier', mention: /missing ngspice/ },
    { tool: ['iverilog', 'vvp'], example: 'digital', stage: 'sequencer', mention: /missing iverilog/ },
    { tool: ['klayout'], example: 'optical', stage: 'example_ring', mention: /missing klayout/ },
];

test.describe('Home: examples report a missing tool', () => {
    for (const c of CASES) {
        test(`without ${c.tool[0]}: the ${c.example} example shows what is missing`, { annotation: covers('home:example-' + c.example) }, async ({ page }) => {
            test.slow();
            const ws = makeWorkspace(SCRATCH, `miss-${c.tool[0]}`);
            const app: App = await startApp({ name: `miss-${c.tool[0]}`, workspace: ws, env: { PATH: pathWithout(...c.tool) } });
            try {
                const ide = await openIde(page, app, ws);
                expect(await generate(page, c.example)).toBe('failed');
                const error = tid(page, `home-example-${c.example}-error`);
                await expect(error).toContainText(`Cannot run stage ${c.stage} on this machine`);
                await expect(error).toContainText(c.mention);
                await expect(error).toContainText('executable not found on PATH');
                // The example link stays enabled so the user can retry after installing the tool.
                await expect(tid(page, `home-example-${c.example}-generate`)).toBeEnabled();
                expect(path.basename(ide.workspace)).toContain('miss-');
            } finally {
                await app.stop();
            }
        });
    }
});
