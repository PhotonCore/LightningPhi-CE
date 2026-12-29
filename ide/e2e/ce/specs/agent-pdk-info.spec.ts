import * as fs from 'fs';
import * as path from 'path';
import { dismissRestartPrompt, sendChat, startAgentApp, autoAllowTools } from '../support/agent';
import { startFakeOpenAI, toolNamesIn, toolResultsIn } from '../support/fake-openai';
import { SCRATCH, makeWorkspace } from '../support/env';
import { covers, expect, openIde, test } from '../support/fixtures';

const MARKER = 'PDK-FILE-CONTENT-MARKER-7f3a';

/**
 * LightningAgent view, CE: a read-only "Chips: <name> → <pdk> · Change…" row on top, and the read-only tool pdk_info.
 * The agent can look at the installed and selected PDKs and suggest a change; only the user changes chips.json (through the dialog).
 */
test.describe('LightningAgent: current chip PDK row and pdk_info', () => {
    test('the row shows the PDK of every chip; Change… opens the dialog; a changed PDK shows in the row and marks dependent conclusions out of date',
        { annotation: covers('view:agent', 'command:lightningphi-choose-chips-and-pdk') }, async ({ page }) => {
            test.slow();
            const fake = await startFakeOpenAI();
            const pdkRoot = path.join(SCRATCH, 'agentpdk-pdks');
            for (const id of ['sky130A', 'ihp-sg13g2']) {
                fs.mkdirSync(path.join(pdkRoot, id), { recursive: true });
            }
            const env = await startAgentApp('agentpdk', fake, { env: { PDK_ROOT: pdkRoot } });
            fs.mkdirSync(path.join(env.workspace, 'afe'), { recursive: true });
            fs.writeFileSync(path.join(env.workspace, 'chips.json'), JSON.stringify({ schema: 1, chips: [{ name: 'afe', kind: 'analog', pdk: 'sky130A', paths: ['afe/**'] }] }, null, 2));
            try {
                const ide = await openIde(page, env.app, env.workspace);
                await dismissRestartPrompt(page);
                await ide.openView('agent');
                const bar = page.locator('[data-testid="agent-chips-bar"]');
                await expect(bar).toBeVisible();
                await expect(bar).toContainText('Chips:');
                await expect(bar.locator('[data-agent-chip="afe"]')).toHaveText('afe → sky130A');
                await bar.locator('[data-agent-chips-change]').click();
                const dialog = page.locator('.dialogBlock');
                const row = dialog.locator('[data-pdk-chip="afe"]');
                await expect(row).toBeVisible();
                await row.locator('[data-pdk-select="afe"]').selectOption('ihp-sg13g2');
                await row.locator('[data-pdk-variant="afe"]').selectOption('bicmos');
                await dialog.getByRole('button', { name: 'Apply' }).click();
                await expect(row.locator('[data-pdk-done]')).toBeVisible({ timeout: 30_000 });
                await expect(dialog.locator('[data-pdk-saved]')).toContainText('out of date');
                await dialog.locator('.closeButton').click();
                await expect(bar.locator('[data-agent-chip="afe"]')).toHaveText('afe → ihp-sg13g2 bicmos');
                expect(JSON.parse(fs.readFileSync(path.join(env.workspace, 'chips.json'), 'utf8')).chips[0].process).toMatchObject({ pdk: 'ihp-sg13g2', variant: 'bicmos' });
            } finally {
                await env.app.stop();
                await fake.close();
            }
        });

    test('pdk_info still runs when the streamed tool_calls chunk carries an empty content (Ark-style)',
        { annotation: covers('view:agent') }, async ({ page }) => {
            test.slow();
            const fake = await startFakeOpenAI([
                { tools: [{ name: 'lightningagent_pdk_info', args: {} }], emptyContentWithTools: true },
                { text: 'Empty-content tool call handled.' },
            ]);
            const pdkRoot = path.join(SCRATCH, 'agentpdkempty-pdks');
            fs.mkdirSync(path.join(pdkRoot, 'siepic-ebeam'), { recursive: true });
            const env = await startAgentApp('agentpdkempty', fake, { env: { PDK_ROOT: pdkRoot } });
            fs.mkdirSync(path.join(env.workspace, 'pic'), { recursive: true });
            fs.writeFileSync(path.join(env.workspace, 'chips.json'), JSON.stringify({ schema: 1, chips: [{ name: 'pic', kind: 'pic', pdk: 'siepic-ebeam', paths: ['pic/**'] }] }, null, 2));
            try {
                const ide = await openIde(page, env.app, env.workspace);
                await dismissRestartPrompt(page);
                await ide.openView('agent');
                const allow = autoAllowTools(page);
                await sendChat(page, 'Which PDK does my chip use?');
                await expect(page.getByText('Empty-content tool call handled.').last()).toBeVisible({ timeout: 90_000 });
                await allow.stop();
                const result = toolResultsIn(fake.requests[1]).at(-1)!;
                expect(result.selected).toMatchObject([{ chip: 'pic', pdk: 'siepic-ebeam' }]);
                expect(JSON.stringify(fake.requests[1])).not.toContain('not found in the response');
            } finally {
                await env.app.stop();
                await fake.close();
            }
        });

    test('pdk_info: the model sees installed and selected PDKs with a profile summary, no PDK file content leaves the machine, and chips.json is not written by the agent',
        { annotation: covers('view:agent') }, async ({ page }) => {
            test.slow();
            const fake = await startFakeOpenAI([
                { tools: [{ name: 'lightningagent_pdk_info', args: {} }] },
                { text: 'The chip uses siepic-ebeam; I suggest keeping it. You can press Change… to pick another PDK.' },
            ]);
            const pdkRoot = path.join(SCRATCH, 'agentpdkinfo-pdks');
            fs.mkdirSync(path.join(pdkRoot, 'siepic-ebeam'), { recursive: true });
            fs.mkdirSync(path.join(pdkRoot, 'sky130A'), { recursive: true });
            fs.writeFileSync(path.join(pdkRoot, 'siepic-ebeam', 'README.txt'), `${MARKER}\n`);
            fs.writeFileSync(path.join(pdkRoot, 'sky130A', 'tech.lef'), `${MARKER}\n`);
            const env = await startAgentApp('agentpdkinfo', fake, { env: { PDK_ROOT: pdkRoot } });
            const chipsFile = path.join(env.workspace, 'chips.json');
            fs.mkdirSync(path.join(env.workspace, 'pic'), { recursive: true });
            fs.writeFileSync(chipsFile, JSON.stringify({ schema: 1, chips: [{ name: 'pic', kind: 'pic', pdk: 'siepic-ebeam', paths: ['pic/**'] }] }, null, 2));
            const before = fs.readFileSync(chipsFile, 'utf8');
            try {
                const ide = await openIde(page, env.app, env.workspace);
                await dismissRestartPrompt(page);
                await ide.openView('agent');
                const allow = autoAllowTools(page);
                await sendChat(page, 'Which PDK does my chip use?');
                await expect(page.getByText('You can press Change… to pick another PDK.').last()).toBeVisible({ timeout: 90_000 });
                await allow.stop();
                expect(toolNamesIn(fake.requests[0]).join(' ')).toContain('lightningagent_pdk_info');
                const result = toolResultsIn(fake.requests[1]).at(-1)!;
                expect(result.selected).toMatchObject([{ chip: 'pic', pdk: 'siepic-ebeam', installed: true, fabricable: true }]);
                expect(result.selected[0].layout_profile.chip_frame).toMatchObject({ required: true, default_um: [605, 410] });
                expect(result.installed.map((i: { id: string }) => i.id)).toEqual(expect.arrayContaining(['siepic-ebeam', 'sky130A']));
                // Request log scan: nothing of the PDK files went to the model
                expect(JSON.stringify([...fake.requests, ...fake.sideRequests])).not.toContain(MARKER);
                // The agent has no way to write the choice
                expect(fs.readFileSync(chipsFile, 'utf8')).toBe(before);
                expect(toolNamesIn(fake.requests[0]).filter(n => /process_propose|pdk_list/.test(n))).toEqual([]);
            } finally {
                await env.app.stop();
                await fake.close();
            }
        });
});
