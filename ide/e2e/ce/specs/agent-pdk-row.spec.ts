import * as fs from 'fs';
import * as path from 'path';
import { dismissRestartPrompt, sendChat, startAgentApp, autoAllowTools } from '../support/agent';
import { startFakeOpenAI, toolResultsIn } from '../support/fake-openai';
import { SCRATCH } from '../support/env';
import { covers, expect, openIde, test } from '../support/fixtures';

const MARKER = 'PDK-ROW-FILE-MARKER-c41e';

function makePdks(name: string, ids: string[]): string {
    const root = path.join(SCRATCH, `${name}-pdks`);
    for (const id of ids) {
        fs.mkdirSync(path.join(root, id), { recursive: true });
        fs.writeFileSync(path.join(root, id, 'README.txt'), `${MARKER}\n`);
    }
    return root;
}

/**
 * The read-only "Chips: <name> → <pdk> · Change…" row on top of the LightningAgent view (design: PDK layout and Agent-side PDK choice, section 4.2).
 * Complements agent-pdk-info.spec.ts: what the row must NOT be able to do, what it shows for several chips / an uninstalled PDK / no chips,
 * and that a PDK changed through the dialog is what the model sees afterwards, with no PDK file content in any model request.
 */
test.describe('LightningAgent: read-only PDK row', () => {
    test('the row is read-only: no editing controls, several chips shown, keyboard opens Change…, closing the dialog without Apply changes nothing',
        { annotation: covers('view:agent', 'command:lightningphi-choose-chips-and-pdk') }, async ({ page }) => {
            test.slow();
            const fake = await startFakeOpenAI();
            const pdkRoot = makePdks('agentrow1', ['sky130A', 'siepic-ebeam']);
            const env = await startAgentApp('agentrow1', fake, { env: { PDK_ROOT: pdkRoot } });
            const chipsFile = path.join(env.workspace, 'chips.json');
            fs.mkdirSync(path.join(env.workspace, 'afe'), { recursive: true });
            fs.mkdirSync(path.join(env.workspace, 'pic'), { recursive: true });
            fs.writeFileSync(chipsFile, JSON.stringify({
                schema: 1,
                chips: [
                    { name: 'afe', kind: 'analog', pdk: 'sky130A', paths: ['afe/**'] },
                    { name: 'pic', kind: 'pic', pdk: 'siepic-ebeam', paths: ['pic/**'] },
                ],
            }, null, 2));
            const before = fs.readFileSync(chipsFile, 'utf8');
            try {
                const ide = await openIde(page, env.app, env.workspace);
                await dismissRestartPrompt(page);
                await ide.openView('agent');
                const bar = page.locator('[data-testid="agent-chips-bar"]');
                await expect(bar).toBeVisible();
                await expect(bar.locator('[data-agent-chip="afe"]')).toHaveText('afe → sky130A');
                await expect(bar.locator('[data-agent-chip="pic"]')).toHaveText('pic → siepic-ebeam');
                // Read-only: nothing to type into or select in the row; the only action is Change…
                await expect(bar.locator('input, select, textarea, [contenteditable="true"]')).toHaveCount(0);
                await expect(bar.locator('[data-agent-chips-change]')).toHaveCount(1);
                // Keyboard: Enter on Change… opens the same dialog as the command
                await bar.locator('[data-agent-chips-change]').focus();
                await page.keyboard.press('Enter');
                const dialog = page.locator('.dialogBlock');
                await expect(dialog.locator('[data-pdk-chip="afe"]')).toBeVisible();
                await expect(dialog.locator('[data-pdk-chip="pic"]')).toBeVisible();
                // Close without Apply: the row and chips.json stay as they were
                await dialog.locator('.closeButton').click();
                await expect(dialog).toBeHidden();
                await expect(bar.locator('[data-agent-chip="afe"]')).toHaveText('afe → sky130A');
                await expect(bar.locator('[data-agent-chips-notice]')).toHaveCount(0);
                expect(fs.readFileSync(chipsFile, 'utf8')).toBe(before);
            } finally {
                await env.app.stop();
                await fake.close();
            }
        });

    test('a chip whose PDK is not installed shows a notice in the row; with no chips.json the row says no PDK is chosen yet',
        { annotation: covers('view:agent') }, async ({ page }) => {
            test.slow();
            const fake = await startFakeOpenAI();
            const pdkRoot = makePdks('agentrow2', ['sky130A']);
            const env = await startAgentApp('agentrow2', fake, { env: { PDK_ROOT: pdkRoot } });
            try {
                const ide = await openIde(page, env.app, env.workspace);
                await dismissRestartPrompt(page);
                await ide.openView('agent');
                const bar = page.locator('[data-testid="agent-chips-bar"]');
                await expect(bar).toBeVisible();
                await expect(bar.locator('[data-agent-chips-empty]')).toHaveText('no PDK chosen yet');
                await expect(bar.locator('[data-agent-chips-change]')).toBeVisible();
                // chips.json appears with a PDK that is registered but not installed here
                fs.mkdirSync(path.join(env.workspace, 'eic'), { recursive: true });
                fs.writeFileSync(path.join(env.workspace, 'chips.json'), JSON.stringify({ schema: 1, chips: [{ name: 'eic', kind: 'digital', pdk: 'gf180mcuD', paths: ['eic/**'] }] }, null, 2));
                await expect(bar.locator('[data-agent-chip="eic"]')).toHaveText('eic → gf180mcuD', { timeout: 30_000 });
                await expect(bar.locator('[data-agent-chips-notice="pdk-not-installed"]')).toContainText('PDK gf180mcuD is registered but not installed');
            } finally {
                await env.app.stop();
                await fake.close();
            }
        });

    test('after Change… picks another PDK the dialog flags dependent conclusions as out of date and the model sees the new PDK; no PDK file content reaches any model request',
        { annotation: covers('view:agent', 'command:lightningphi-choose-chips-and-pdk') }, async ({ page }) => {
            test.slow();
            const fake = await startFakeOpenAI([
                { tools: [{ name: 'lightningagent_pdk_info', args: {} }] },
                { text: 'Your chip now uses ihp-sg13g2.' },
            ]);
            const pdkRoot = makePdks('agentrow3', ['sky130A', 'ihp-sg13g2']);
            const env = await startAgentApp('agentrow3', fake, { env: { PDK_ROOT: pdkRoot } });
            fs.mkdirSync(path.join(env.workspace, 'afe'), { recursive: true });
            fs.writeFileSync(path.join(env.workspace, 'chips.json'), JSON.stringify({ schema: 1, chips: [{ name: 'afe', kind: 'analog', pdk: 'sky130A', paths: ['afe/**'] }] }, null, 2));
            try {
                const ide = await openIde(page, env.app, env.workspace);
                await dismissRestartPrompt(page);
                await ide.openView('agent');
                const bar = page.locator('[data-testid="agent-chips-bar"]');
                await bar.locator('[data-agent-chips-change]').click();
                const dialog = page.locator('.dialogBlock');
                const row = dialog.locator('[data-pdk-chip="afe"]');
                await row.locator('[data-pdk-select="afe"]').selectOption('ihp-sg13g2');
                await dialog.getByRole('button', { name: 'Apply' }).click();
                await expect(row.locator('[data-pdk-done]')).toBeVisible({ timeout: 30_000 });
                await expect(dialog.locator('[data-pdk-saved]')).toContainText('out of date');
                await dialog.locator('.closeButton').click();
                await expect(bar.locator('[data-agent-chip="afe"]')).toContainText('ihp-sg13g2');
                const allow = autoAllowTools(page);
                await sendChat(page, 'Which PDK does afe use now?');
                await expect(page.getByText('Your chip now uses ihp-sg13g2.').last()).toBeVisible({ timeout: 90_000 });
                await allow.stop();
                const result = toolResultsIn(fake.requests[1]).at(-1)!;
                expect(result.selected).toMatchObject([{ chip: 'afe', pdk: 'ihp-sg13g2', installed: true }]);
                // Request log scan: neither the PDK file content nor the PDK root path left the machine
                const log = JSON.stringify([...fake.requests, ...fake.sideRequests]);
                expect(log).not.toContain(MARKER);
                expect(log).not.toContain(pdkRoot);
            } finally {
                await env.app.stop();
                await fake.close();
            }
        });
});
