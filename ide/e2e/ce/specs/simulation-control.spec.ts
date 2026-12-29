import * as fs from 'fs';
import * as path from 'path';
import { startApp } from '../support/app';
import { SCRATCH, makeWorkspace } from '../support/env';
import { covers, expect, openIde, test } from '../support/fixtures';
import { accept, createStageRun, expectStageState, stageRow, stageRun } from '../support/sim';

/** Stop and a second run need a stage that is still running when the test acts: a stand-in ngspice that sleeps. */
function slowNgspice(): { dir: string; started: string } {
    const dir = path.join(SCRATCH, 'slow-ngspice');
    const started = path.join(dir, 'started');
    fs.mkdirSync(dir, { recursive: true });
    fs.rmSync(started, { force: true });
    fs.writeFileSync(path.join(dir, 'ngspice'), `#!/bin/sh\ntouch '${started}'\nsleep 300\n`, { mode: 0o755 });
    return { dir, started };
}

test('Stop ends a running stage; the stage can then be run again', { annotation: covers('stage:amplifier', 'view:simulation') }, async ({ page }) => {
    test.slow();
    const ws = makeWorkspace(SCRATCH, 'stop');
    const ngspice = slowNgspice();
    const app = await startApp({ name: 'stop', workspace: ws, env: { PATH: `${ngspice.dir}${path.delimiter}${process.env.PATH}` } });
    try {
        const ide = await openIde(page, app, ws);
        const run = await createStageRun(ide, 'stop');
        await stageRun(page, 'amplifier').click();
        await accept(page).click();
        await expectStageState(page, 'amplifier', /checking/);
        const stop = stageRow(page, 'amplifier').getByRole('button', { name: 'Stop' });
        await expect(stop).toBeVisible();
        await expect(stageRun(page, 'amplifier')).toHaveCount(0);
        // Stop only once the stage script is inside its stage (it has called ngspice): stopped any earlier there is no
        // stage.json yet and the row shows "Stopped from the IDE." instead of the stage's own "Terminated" record.
        await expect.poll(() => fs.existsSync(ngspice.started), { timeout: 60_000 }).toBe(true);
        await stop.click();
        await expectStageState(page, 'amplifier', /failed/);
        await expect(stageRow(page, 'amplifier')).toContainText('Terminated');
        await expect(stageRow(page, 'amplifier').getByRole('button', { name: 'Stop' })).toHaveCount(0);
        // The process is gone and the stage is runnable again
        await expect(stageRun(page, 'amplifier')).toBeVisible();
        expect(run).toContain('stop');
    } finally {
        await app.stop();
    }
});
