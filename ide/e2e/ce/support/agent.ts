import { Page, expect } from '@playwright/test';
import { App, startApp } from './app';
import { SCRATCH, makeWorkspace } from './env';
import { FakeOpenAI } from './fake-openai';

export interface AgentEnv { app: App; workspace: string }

/**
 * A CE backend whose user settings register the fake OpenAI-compatible endpoint (name "fake", model "fake") as the default model.
 * `apiKey` overrides the key the settings carry (to exercise a missing or wrong key).
 */
export async function startAgentApp(name: string, fake: Pick<FakeOpenAI, 'url' | 'apiKey'> | { url: string; apiKey: string }, opts: { apiKey?: string | null; env?: Record<string, string> } = {}): Promise<AgentEnv> {
    const workspace = makeWorkspace(SCRATCH, name);
    const key = opts.apiKey === undefined ? fake.apiKey : opts.apiKey;
    const app = await startApp({
        name, workspace, env: opts.env,
        settings: {
            'lightningflow.ai.endpoints': [{ name: 'fake', url: fake.url, ...(key ? { apiKey: key } : {}), models: ['fake'] }],
            'lightningflow.ai.defaultModel': 'fake/fake',
        },
    });
    return { app, workspace };
}

/** Theia asks to restart after AI settings change: dismiss that dialog whenever it shows. */
export async function dismissRestartPrompt(page: Page): Promise<void> {
    const dialog = page.locator('.theia-dialog-shell, .dialogOverlay').filter({ hasText: /requires a restart/i }).first();
    await page.addLocatorHandler(dialog, async d => { await d.getByRole('button', { name: 'Cancel' }).click(); });
}

/** Type into the LightningAgent chat input and send with Enter. */
export async function sendChat(page: Page, text: string): Promise<void> {
    const input = page.locator('.theia-ChatInput-Editor:visible').first();
    await input.click();
    await page.keyboard.type(text);
    await page.keyboard.press('Enter');
}

/**
 * Clicks "Allow" on the tool-confirmation cards Theia shows for every tool call (the flow approval dialog is separate and is
 * answered by the test). Returns how many times it clicked and a stop function.
 */
export function autoAllowTools(page: Page): { count: () => number; stop: () => Promise<void> } {
    let n = 0;
    let running = true;
    const allow = page.getByRole('button', { name: 'Allow', exact: true });
    const loop = (async () => {
        while (running) {
            try {
                if (await allow.first().isVisible()) {
                    await allow.first().click({ timeout: 2000 });
                    n++;
                }
            } catch { /* gone before the click */ }
            await page.waitForTimeout(150).catch(() => undefined);
        }
    })();
    return { count: () => n, stop: async () => { running = false; await loop; } };
}

/** The flow approval dialog of a stage (title / body), answered with Approve or Reject. */
export async function answerApproval(page: Page, stage: string, decision: 'Approve' | 'Reject'): Promise<string> {
    const dialog = page.locator('.dialogBlock').filter({ hasText: stage });
    await expect(dialog).toBeVisible({ timeout: 60_000 });
    const text = (await dialog.locator('.dialogContent').innerText()).trim();
    await dialog.getByRole('button', { name: decision, exact: true }).click();
    await expect(dialog).toBeHidden();
    return text;
}
