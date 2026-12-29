import * as fs from 'fs';
import * as path from 'path';
import { startApp } from '../support/app';
import { AgentEnv, answerApproval, autoAllowTools, dismissRestartPrompt, sendChat, startAgentApp } from '../support/agent';
import { FakeOpenAI, Turn, startFakeOpenAI, toolNamesIn, toolResultsIn } from '../support/fake-openai';
import { SCRATCH, makeWorkspace } from '../support/env';
import { allowConsole, covers, expect, openIde, test } from '../support/fixtures';

const TOOL = (n: string) => `lightningagent_${n}`;
const RUN_SEQUENCER = (run: string, extra: Record<string, unknown> = {}): Turn => ({
    tools: [{ name: TOOL('flow_run_stage'), args: { run, stage: 'sequencer', idempotency_key: `${run}-1`, params: { channels: 2, stagger_ticks: 2 }, ...extra } }],
});
const GET_STAGE = (run: string): Turn => ({ tools: [{ name: TOOL('flow_get_stage'), args: { run, stage: 'sequencer', wait_s: 60 } }] });

/** Fake model + a backend that points at it; torn down after each test. */
function agentTest(name: string, turns: Turn[], opts: { apiKey?: string | null } = {}) {
    const state: { fake?: FakeOpenAI; env?: AgentEnv } = {};
    const setup = async () => {
        state.fake = await startFakeOpenAI(turns);
        state.env = await startAgentApp(name, state.fake, opts);
        return { fake: state.fake, env: state.env };
    };
    const teardown = async () => {
        await state.env?.app.stop();
        await state.fake?.close();
    };
    return { setup, teardown };
}

test.describe('LightningAgent: chat with a scripted OpenAI-compatible model', () => {
    test.beforeEach(() => { test.slow(); });

    test('settings: the AI endpoint editor writes endpoint and default model to the user settings (never to the workspace)',
        { annotation: covers('pref:lightningflow.ai.endpoints', 'pref:lightningflow.ai.defaultModel') }, async ({ page }) => {
            const fake = await startFakeOpenAI();
            const ws = makeWorkspace(SCRATCH, 'agentcfg');
            const app = await startApp({ name: 'agentcfg', workspace: ws });
            try {
                const ide = await openIde(page, app, ws);
                await dismissRestartPrompt(page);
                await page.locator('.lf-header-workspace').click();
                await page.keyboard.press('Control+Comma');
                const search = page.locator('.settings-search-input');
                await search.fill('lightningflow.ai');
                const endpoints = page.locator('[data-pref-id="lightningflow.ai.endpoints"]');
                await expect(endpoints).toBeVisible();
                await expect(page.locator('[data-pref-id="lightningflow.ai.defaultModel"]')).toBeVisible();
                await endpoints.getByRole('button', { name: 'Add endpoint' }).click();
                const card = endpoints.locator('.lf-ai-endpoint').first();
                const fill = async (label: string, v: string) => {
                    const input = card.locator('.lf-ai-endpoint-field', { hasText: label }).locator('input');
                    await input.fill(v);
                    await input.press('Tab');
                };
                await fill('Name', 'fake');
                await fill('Base URL', fake.url);
                await fill('API key', fake.apiKey);
                await fill('Models', 'fake');
                // The editor redraws when focus leaves it (so typing does not lose the cursor)
                await search.click();
                await expect(card.locator('.lf-ai-endpoint-ids')).toContainText('fake/fake');
                const defaultModel = page.locator('[data-pref-id="lightningflow.ai.defaultModel"] select.lf-ai-default-model');
                await expect(defaultModel.locator('option', { hasText: 'fake/fake' })).toHaveCount(1);
                await defaultModel.selectOption('fake/fake');
                const settingsFile = path.join(app.configDir, 'settings.json');
                await expect.poll(() => JSON.parse(fs.readFileSync(settingsFile, 'utf8'))['lightningflow.ai.defaultModel']).toBe('fake/fake');
                const saved = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
                expect(saved['lightningflow.ai.endpoints']).toEqual([{ name: 'fake', url: fake.url, apiKey: fake.apiKey, models: ['fake'] }]);
                // Workspace-level settings stay untouched
                expect(fs.existsSync(path.join(ws, '.theia', 'settings.json'))).toBe(false);
            } finally {
                await app.stop();
                await fake.close();
            }
        });

    test('conversation: the model calls the flow tools, the sequencer really runs, the tool results reach the model, the answer is shown',
        { annotation: covers('view:agent', 'stage:sequencer', 'toolbar:agent/sessions/create') }, async ({ page }) => {
            const t = agentTest('agentrun', [
                { tools: [{ name: TOOL('flow_capabilities'), args: {} }] }, RUN_SEQUENCER('chat-run'), GET_STAGE('chat-run'),
                { text: 'The sequencer finished: constraints are met.' },
            ]);
            const { fake, env } = await t.setup();
            try {
                const ide = await openIde(page, env.app, env.workspace);
                await dismissRestartPrompt(page);
                await ide.openView('agent');
                await expect(ide.sidePanel()).toContainText('fake/fake');
                const allow = autoAllowTools(page);
                await sendChat(page, 'Run the sequencer with 2 channels and tell me whether the constraints are met.');
                await expect(page.getByText('The sequencer finished: constraints are met.').last()).toBeVisible({ timeout: 90_000 });
                await allow.stop();
                // The model was asked four times, always with the five flow tools and nothing from the commercial editions
                expect(fake.requests).toHaveLength(4);
                const offered = toolNamesIn(fake.requests[0]);
                expect(offered).toEqual(expect.arrayContaining(['flow_capabilities', 'flow_run_stage', 'flow_get_stage', 'flow_cancel_stage', 'flow_get_artifact'].map(TOOL)));
                expect(offered.filter(n => /ladder|gen_|dse|epda|model_|architect/i.test(n))).toEqual([]);
                expect(allow.count()).toBeGreaterThan(0);
                // Tool results are real: capabilities list the CE stages, the run reached done with its artifacts
                const caps = JSON.stringify(toolResultsIn(fake.requests[1]));
                for (const s of ['sequencer', 'amplifier', 'example_ring']) {
                    expect(caps).toContain(s);
                }
                const done = toolResultsIn(fake.requests[3]).at(-1)!;
                expect(done).toMatchObject({ run: 'chat-run', stage: 'sequencer', state: 'done', stage_status: 'ok' });
                const stage = JSON.parse(fs.readFileSync(path.join(env.workspace, 'out', 'runs', 'chat-run', 'sequencer', 'stage.json'), 'utf8'));
                expect(stage.params).toMatchObject({ channels: 2, stagger_ticks: 2 });
                // Zero egress: the model server only saw loopback peers
                expect(fake.peers.every(p => /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(p))).toBe(true);
            } finally {
                await t.teardown();
            }
        });

    test('approval: re-running a finished stage with force asks the user; Approve starts it again, Reject starts nothing',
        { annotation: covers('stage:sequencer') }, async ({ page }) => {
            const t = agentTest('agentapprove', [
                RUN_SEQUENCER('ap-run'), GET_STAGE('ap-run'), { text: 'first run done' },
                RUN_SEQUENCER('ap-run', { force: true, idempotency_key: 'ap-run-2' }), GET_STAGE('ap-run'), { text: 'rerun approved and done' },
                RUN_SEQUENCER('ap-run', { force: true, idempotency_key: 'ap-run-3' }), GET_STAGE('ap-run'), { text: 'rerun was rejected' },
            ]);
            const { fake, env } = await t.setup();
            try {
                const ide = await openIde(page, env.app, env.workspace);
                await dismissRestartPrompt(page);
                await ide.openView('agent');
                const allow = autoAllowTools(page);
                const stageJson = path.join(env.workspace, 'out', 'runs', 'ap-run', 'sequencer', 'stage.json');
                await sendChat(page, 'run the sequencer');
                await expect(page.getByText('first run done').last()).toBeVisible({ timeout: 90_000 });
                const started1 = JSON.parse(fs.readFileSync(stageJson, 'utf8')).started;
                // force re-run -> approval dialog -> Approve
                await sendChat(page, 'run it again with force');
                const text = await answerApproval(page, 'sequencer', 'Approve');
                expect(text).toMatch(/force|already|re-?run/i);
                // The dialog shows the command that really runs on this machine, not the container wrapper of the commercial editions
                expect(text).toMatch(/Command: /);
                expect(text).not.toContain('photonics-tools.sh');
                expect(text).toContain('examples/sequencer/run.py');
                await expect(page.getByText('rerun approved and done').last()).toBeVisible({ timeout: 90_000 });
                expect(toolResultsIn(fake.requests[5]).at(-1)).toMatchObject({ state: 'done', stage_status: 'ok' });
                await expect.poll(() => JSON.parse(fs.readFileSync(stageJson, 'utf8')).started).not.toBe(started1);
                const started2 = JSON.parse(fs.readFileSync(stageJson, 'utf8')).started;
                // force re-run -> Reject
                await sendChat(page, 'and once more');
                await answerApproval(page, 'sequencer', 'Reject');
                await expect(page.getByText('rerun was rejected').last()).toBeVisible({ timeout: 90_000 });
                expect(JSON.stringify(toolResultsIn(fake.requests[8]))).toMatch(/rejected/);
                expect(JSON.parse(fs.readFileSync(stageJson, 'utf8')).started).toBe(started2);
                await allow.stop();
            } finally {
                await t.teardown();
            }
        });

    test('tool failure: an unknown stage comes back to the model as an error and the conversation goes on',
        { annotation: covers('view:agent') }, async ({ page }) => {
            const t = agentTest('agenttoolfail', [
                { tools: [{ name: TOOL('flow_run_stage'), args: { run: 'bad-run', stage: 'no_such_stage', idempotency_key: 'x' } }] },
                { text: 'That stage does not exist; the available stages are listed in the capabilities.' },
            ]);
            const { fake, env } = await t.setup();
            try {
                const ide = await openIde(page, env.app, env.workspace);
                await dismissRestartPrompt(page);
                await ide.openView('agent');
                const allow = autoAllowTools(page);
                await sendChat(page, 'run no_such_stage');
                await expect(page.getByText('That stage does not exist').last()).toBeVisible({ timeout: 90_000 });
                await allow.stop();
                const result = JSON.stringify(toolResultsIn(fake.requests[1]));
                expect(result).toMatch(/no_such_stage|unknown stage|not a stage/i);
                expect(fs.existsSync(path.join(env.workspace, 'out', 'runs', 'bad-run', 'no_such_stage'))).toBe(false);
            } finally {
                await t.teardown();
            }
        });

    test('errors: a wrong API key, an unreachable endpoint and a model error each show up in the chat instead of hanging',
        { annotation: covers('view:agent') }, async ({ page }, testInfo) => {
            allowConsole(testInfo, /.*/, 'failed model requests are logged by the AI client');
            const fake = await startFakeOpenAI([{ error: { status: 400, message: 'fake upstream exploded' } }, { text: 'recovered' }]);
            const wrong = await startAgentApp('agenterr', fake, { apiKey: 'sk-wrong-key' });
            try {
                const ide = await openIde(page, wrong.app, wrong.workspace);
                await dismissRestartPrompt(page);
                await ide.openView('agent');
                await sendChat(page, 'hello');
                // 401 from the endpoint: the chat shows the provider's message and the key is never echoed
                await expect(page.locator('.theia-ChatNode').filter({ hasText: /Incorrect API key|401|invalid_api_key/i }).last()).toBeVisible({ timeout: 60_000 });
                expect(fake.auth.at(-1)).toBe('Bearer sk-wrong-key');
                await expect(ide.mainPanel()).not.toContainText(fake.apiKey);
            } finally {
                await wrong.app.stop();
            }
            // Unreachable endpoint: a port nothing listens on
            await fake.close();
            const closed = await startAgentApp('agentdown', { url: 'http://127.0.0.1:1/v1', apiKey: 'sk-x' });
            try {
                const ide = await openIde(page, closed.app, closed.workspace);
                await dismissRestartPrompt(page);
                await ide.openView('agent');
                await sendChat(page, 'anyone there?');
                await expect(page.locator('.theia-ChatNode').filter({ hasText: /ECONNREFUSED|connect|fetch failed|Connection error|network/i }).last()).toBeVisible({ timeout: 60_000 });
            } finally {
                await closed.app.stop();
            }
        });

    test('server error and Stop: a model error is reported; a model that never answers can be stopped from the chat',
        { annotation: covers('view:agent') }, async ({ page }, testInfo) => {
            allowConsole(testInfo, /.*/, 'failed model requests are logged by the AI client');
            const t = agentTest('agenthang', [{ error: { status: 400, message: 'fake upstream exploded' } }, { hang: true }, { text: 'back again' }]);
            const { env } = await t.setup();
            try {
                const ide = await openIde(page, env.app, env.workspace);
                await dismissRestartPrompt(page);
                await ide.openView('agent');
                await sendChat(page, 'first question');
                await expect(page.locator('.theia-ChatNode').filter({ hasText: /fake upstream exploded|400/ }).last()).toBeVisible({ timeout: 60_000 });
                await sendChat(page, 'second question');
                const stop = page.locator('.codicon-stop-circle:visible').first();
                await expect(stop).toBeVisible({ timeout: 30_000 });
                await stop.click();
                await expect(stop).toBeHidden({ timeout: 30_000 });
                await sendChat(page, 'third question');
                await expect(page.getByText('back again').last()).toBeVisible({ timeout: 60_000 });
            } finally {
                await t.teardown();
            }
        });

    test('missing key: an endpoint without API key and no model configured are explained, and no commercial entry points are shown',
        { annotation: covers('view:agent', 'toolbar:agent/connected/refresh') }, async ({ page }) => {
            const ws = makeWorkspace(SCRATCH, 'agentnone');
            const app = await startApp({ name: 'agentnone', workspace: ws });
            try {
                const ide = await openIde(page, app, ws);
                await ide.openView('agent');
                await expect(ide.sidePanel()).toContainText('No language model is configured for LightningAgent™.');
                // Sections of the CE agent view: sessions, requirements, connections; the requirement footer has no DSE / EPDA hand-off
                for (const s of ['Sessions', 'Requirements', 'Connected']) {
                    await expect(ide.sidePanel().locator('.theia-view-container-part-header', { hasText: new RegExp(`^${s}`) }).first()).toBeVisible();
                }
                const body = (await ide.mainPanel().innerText()) + (await ide.sidePanel().innerText());
                for (const pro of ['Agent_EPDA', 'LightningDSE', 'Model Design', 'Model Training', 'Co-verification', 'Design agent', 'ladder']) {
                    expect(body, pro).not.toContain(pro);
                }
            } finally {
                await app.stop();
            }
        });
});
