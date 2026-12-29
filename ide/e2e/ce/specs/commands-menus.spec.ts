import { covers, expect, test, useSharedIde } from '../support/fixtures';

test.describe('Header, main menu and command palette', () => {
    const getIde = useSharedIde();

    test('hamburger menu lists the seven top-level menus; View has every CE view, Help has the manual',
        { annotation: covers('header:menu', 'menu:view/home', 'menu:view/lightningagent', 'menu:view/lightningpds', 'menu:view/schematic', 'menu:view/simulation', 'menu:view/layout', 'menu:view/explorer', 'menu:view/source-control', 'menu:view/new-surfer-tab', 'menu:help/open-user-manual') },
        async () => {
            const { page } = getIde();
            await page.locator('.lf-header-menu').click();
            await expect(page.locator('.lm-Menu:visible .lm-Menu-itemLabel')).toHaveText(['File', 'Edit', 'Selection', 'View', 'Go', 'Terminal', 'Help']);
            await page.locator('.lm-Menu:visible .lm-Menu-item', { hasText: /^\s*View/ }).first().hover();
            const view = page.locator('.lm-Menu:visible').last().locator('.lm-Menu-itemLabel');
            for (const label of ['Home', 'LightningAgent™', 'LightningPDS™', 'Schematic', 'Simulation', 'Layout', 'Explorer', 'Source Control', 'New Surfer Tab']) {
                await expect(view.filter({ hasText: new RegExp(`^${label}$`) }), label).toHaveCount(1);
            }
            for (const gone of ['LightningDSE™', 'Model Design', 'Model Training', 'E/O Co-verification']) {
                await expect(view.filter({ hasText: gone })).toHaveCount(0);
            }
            await page.locator('.lm-Menu:visible .lm-Menu-item', { hasText: /^\s*Help/ }).first().hover();
            await expect(page.locator('.lm-Menu:visible').last().locator('.lm-Menu-itemLabel')).toContainText(['About', 'Open User Manual']);
            await page.keyboard.press('Escape');
            await page.keyboard.press('Escape');
        });

    test('View menu entries switch the current view', { annotation: covers('menu:view/simulation', 'menu:view/layout') }, async () => {
        const ide = getIde();
        for (const [label, key] of [['Simulation', 'simulation'], ['Layout', 'layout']] as const) {
            await ide.page.locator('.lf-header-menu').click();
            await ide.page.locator('.lm-Menu:visible .lm-Menu-item', { hasText: /^\s*View/ }).first().hover();
            await ide.page.locator('.lm-Menu:visible').last().locator('.lm-Menu-item', { hasText: new RegExp(`^\\s*${label}$`) }).click();
            await expect(ide.tab(key)).toHaveClass(/lm-mod-current/);
        }
    });

    test('palette: View: Toggle <view> switches the view',
        { annotation: covers('command:view-toggle-home', 'command:view-toggle-lightningagent', 'command:view-toggle-lightningpds', 'command:view-toggle-schematic', 'command:view-toggle-simulation', 'command:view-toggle-layout', 'command:view-toggle-explorer', 'command:view-toggle-source-control') },
        async () => {
            const ide = getIde();
            for (const [label, key] of [['Schematic', 'schematic'], ['Simulation', 'simulation'], ['Layout', 'layout'], ['LightningPDS™', 'pds'], ['LightningAgent™', 'agent'], ['Explorer', 'explorer'], ['Source Control', 'scm']] as const) {
                await ide.runCommand(`View: Toggle ${label}`);
                await expect(ide.tab(key)).toHaveClass(/lm-mod-current/);
                await expect(ide.sidePanel()).toBeVisible();
            }
            await ide.runCommand('View: Toggle Home');
            await expect.poll(() => ide.scope()).toBe('home');
        });

    test('palette: LightningPhi commands are listed and none from the commercial editions',
        { annotation: covers('command:lightningphi-run-simulation', 'command:lightningphi-open-user-manual', 'command:lightningphi-new-surfer-tab', 'command:lightningphi-choose-chips-and-pdk', 'command:lightningphi-open-session-workspace', 'command:lightningphi-continue-in-new-workspace', 'command:lightningphi-end-or-discard-session-workspace') },
        async () => {
            const ide = getIde();
            const labels = await ide.paletteLabels('Lightning');
            for (const l of ['LightningPhi™: Run Simulation…', 'LightningPhi™: Open User Manual', 'LightningPhi™: New Surfer Tab', 'LightningPhi™: Choose Chips and PDK…',
                'LightningPhi™: Open Session Workspace…', 'LightningPhi™: Continue in New Workspace…', 'LightningPhi™: End or Discard Session Workspace…']) {
                expect(labels, l).toContain(l);
            }
            expect(labels.filter(l => /DSE™|Co-?verif|Model Design|Model Training|Architect/i.test(l))).toEqual([]);
            // Loading a PIC spec from a DSE run is a LightningDSE feature: the CE has neither the runs nor the command
            expect(labels.filter(l => /\bDSE\b/.test(l))).toEqual([]);
        });

    test('palette: Run Simulation… opens the launch dialog', { annotation: covers('command:lightningphi-run-simulation') }, async () => {
        const ide = getIde();
        await ide.runCommand('LightningPhi™: Run Simulation…');
        const dialog = ide.page.locator('.dialogBlock');
        await expect(dialog.locator('.dialogTitle')).toContainText('Run Simulation');
        await expect(dialog.getByRole('button', { name: 'Stage run' })).toBeVisible();
        await dialog.getByRole('button', { name: 'Cancel' }).click();
        await expect(dialog).toBeHidden();
    });

    test('palette: Choose Chips and PDK… opens a dialog that names the chips and says no PDK is registered',
        { annotation: covers('command:lightningphi-choose-chips-and-pdk') }, async () => {
            const ide = getIde();
            await ide.runCommand('LightningPhi™: Choose Chips and PDK…');
            const dialog = ide.page.locator('.dialogBlock');
            await expect(dialog.locator('.dialogTitle')).toContainText('Chips and PDK');
            await expect(dialog).toContainText('Only installed, registered PDKs are listed');
            await expect(dialog).toContainText('No installed PDK is registered');
            await dialog.locator('.closeButton').click();
            await expect(dialog).toBeHidden();
        });

    test('palette: session commands explain that session workspaces need an accel-dse repository',
        { annotation: covers('command:lightningphi-open-session-workspace', 'command:lightningphi-continue-in-new-workspace', 'command:lightningphi-end-or-discard-session-workspace') },
        async () => {
            const ide = getIde();
            for (const [label, text] of [
                ['LightningPhi™: Open Session Workspace…', /not an accel-dse repository|accel-dse repository/],
                ['LightningPhi™: Continue in New Workspace…', /need an accel-dse repository/],
                ['LightningPhi™: End or Discard Session Workspace…', /not an accel-dse repository|accel-dse repository/],
            ] as const) {
                await ide.runCommand('Notifications: Clear All Notifications');
                await expect(ide.page.locator('.theia-notification-list-item')).toHaveCount(0);
                await ide.runCommand(label);
                await expect(ide.page.locator('.theia-notification-list-item').filter({ hasText: text }).first(), label).toBeVisible();
            }
        });

    test('palette: Load PIC Spec From a DSE Run… is not offered (the CE has no DSE runs to load a spec from)', async () => {
        const ide = getIde();
        expect((await ide.paletteLabels('Load PIC Spec')).filter(l => /Load PIC Spec/i.test(l))).toEqual([]);
        expect((await ide.paletteLabels('From a DSE Run')).filter(l => /DSE Run/i.test(l))).toEqual([]);
    });

    test('palette: New Surfer Tab opens a Waveform tab in Simulation', { annotation: covers('command:lightningphi-new-surfer-tab', 'menu:view/new-surfer-tab') }, async () => {
        const ide = getIde();
        await ide.runCommand('LightningPhi™: New Surfer Tab');
        await expect(ide.tab('simulation')).toHaveClass(/lm-mod-current/);
        await expect(ide.mainTabs().filter({ hasText: 'Waveform' }).first()).toBeVisible();
    });

    test('header: the manual button opens the user manual in a new browser tab; Help > Open User Manual and the palette command do the same',
        { annotation: covers('header:manual', 'menu:help/open-user-manual', 'command:lightningphi-open-user-manual') }, async () => {
            const ide = getIde();
            const open = async (action: () => Promise<void>) => {
                const popup = ide.page.context().waitForEvent('page');
                await action();
                const manual = await popup;
                await manual.waitForLoadState();
                expect(manual.url()).toContain('/lightningflow/manual/');
                await expect(manual.locator('body')).toContainText(/manual/i);
                await manual.close();
            };
            await open(() => ide.page.locator('.lf-header-button[title="User manual"]').click());
            await open(() => ide.runCommand('LightningPhi™: Open User Manual'));
            await open(async () => {
                await ide.page.locator('.lf-header-menu').click();
                await ide.page.locator('.lm-Menu:visible .lm-Menu-item', { hasText: /^\s*Help/ }).first().hover();
                await ide.page.locator('.lm-Menu:visible').last().locator('.lm-Menu-item', { hasText: 'Open User Manual' }).click();
            });
        });

    test('header: theme toggle switches between dark and light and back', { annotation: covers('header:theme') }, async () => {
        const { page } = getIde();
        const btn = () => page.locator('.lf-header-button').filter({ has: page.locator('.codicon-color-mode') });
        await expect(btn()).toHaveAttribute('title', 'Switch to light theme');
        await btn().click();
        await expect(btn()).toHaveAttribute('title', 'Switch to dark theme');
        await expect(page.locator('body')).toHaveClass(/theia-light/);
        await btn().click();
        await expect(btn()).toHaveAttribute('title', 'Switch to light theme');
        await expect(page.locator('body')).toHaveClass(/theia-dark/);
    });

    test('header: the language menu offers English and Simplified Chinese', { annotation: covers('header:language') }, async () => {
        const { page } = getIde();
        await page.locator('.lf-header-lang').click();
        await expect(page.locator('.lm-Menu:visible .lm-Menu-itemLabel')).toHaveText(['English', '简体中文']);
        await page.keyboard.press('Escape');
    });

    test('header: the AI Chat button toggles the chat panel', { annotation: covers('header:chat') }, async () => {
        const { page } = getIde();
        const btn = page.locator('.lf-header-chat');
        await btn.click();
        await expect(btn).toHaveClass(/lf-active/);
        await expect(page.locator('#chat-view-widget')).toBeVisible();
        await btn.click();
        await expect(btn).not.toHaveClass(/lf-active/);
        await expect(page.locator('#chat-view-widget')).toBeHidden();
    });
});
