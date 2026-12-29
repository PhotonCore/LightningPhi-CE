import { Locator, Page, expect } from '@playwright/test';
import { Ide } from './fixtures';

/** The Run tab widget in the main area. */
export const runTab = (page: Page) => page.locator('.lf-simulation:visible, .lf-sim-run:visible').first();
export const stageRow = (page: Page, stage: string): Locator => page.locator(`.lf-run-stage-row[data-stage="${stage}"]:visible`);
export const stageRun = (page: Page, stage: string): Locator => stageRow(page, stage).locator('.lf-run-stage-run');
export const dialog = (page: Page) => page.locator('.lf-stage-params');
export const field = (page: Page, p: string) => dialog(page).locator(`[data-param="${p}"]`);
export const accept = (page: Page) => page.locator('.dialogControl .theia-button.main');

/** Runs section "+" -> Stage run -> name -> Run. Resolves with the run id shown in the new Run tab. */
export async function createStageRun(ide: Ide, name: string): Promise<string> {
    const { page } = ide;
    await ide.openView('simulation');
    const head = page.locator('#theia-left-side-panel .theia-view-container-part-header', { hasText: /^Runs/ }).first();
    await head.hover();
    await head.locator('xpath=..').locator('[id="lightningflow.pane.create"]').click();
    const dlg = page.locator('.dialogBlock');
    await dlg.getByRole('button', { name: 'Stage run' }).click();
    await dlg.locator('.lf-sim-launch-body input').fill(name);
    await dlg.getByRole('button', { name: 'Run', exact: true }).click();
    const tab = ide.mainTabs().filter({ hasText: new RegExp(`^Run: .*${name}$`) });
    await expect(tab).toBeVisible();
    const title = (await tab.innerText()).trim();
    return title.replace(/^Run:\s*/, '');
}

/** Wait until a stage row shows the given state badge text. */
export async function expectStageState(page: Page, stage: string, state: RegExp | string, timeout = 120_000): Promise<void> {
    await expect(stageRow(page, stage).locator('.lf-run-stage-badge .lf-run-stage-text')).toHaveText(state, { timeout });
}
