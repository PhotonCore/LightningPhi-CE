import { Page, expect } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';

export type ExampleId = 'digital' | 'optical' | 'analog';

/** The one-line row of an example under "Create new design". */
export const card = (page: Page, id: ExampleId) => page.locator(`[data-testid="home-example-${id}"]`);
export const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);

/** Click an example's title (it generates and opens the result) and wait for its outcome (summary, open button or error). */
export async function generate(page: Page, id: ExampleId, timeout = 240_000): Promise<'ok' | 'failed'> {
    await tid(page, `home-example-${id}-generate`).click();
    const done = page.locator(`[data-testid="home-example-${id}-open"], [data-testid="home-example-${id}-summary"], [data-testid="home-example-${id}-error"]`).first();
    await done.waitFor({ state: 'attached', timeout });
    return await tid(page, `home-example-${id}-error`).count() ? 'failed' : 'ok';
}

/** The run id printed on a finished example row ("Done · run <id>"). */
export async function runIdOf(page: Page, id: ExampleId): Promise<string> {
    const text = (await tid(page, `home-example-${id}-status`).textContent()) ?? '';
    const m = /run (\S+)/.exec(text);
    expect(m, `run id in "${text}"`).toBeTruthy();
    return m![1];
}

export const runFile = (workspace: string, run: string, rel: string) => path.join(workspace, 'out', 'runs', run, rel);
export const runFileExists = (workspace: string, run: string, rel: string) => fs.existsSync(runFile(workspace, run, rel));
