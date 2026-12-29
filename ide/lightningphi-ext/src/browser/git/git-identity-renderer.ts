import { inject, injectable, interfaces } from '@theia/core/shared/inversify';
import { nls } from '@theia/core/lib/common/nls';
import { PreferenceLeafNodeRenderer, PreferenceNodeRenderer } from '@theia/preferences/lib/browser/views/components/preference-node-renderer';
import { PreferenceLeafNodeRendererContribution } from '@theia/preferences/lib/browser/views/components/preference-node-renderer-creator';
import { Preference } from '@theia/preferences/lib/browser/util/preference-types';
import { DEFAULT_GIT_IDENTITY, GitIdentity, validateGitIdentity } from '../../common/git-identity';
import { GitIdentityClient } from './git-identity-client';
import { GIT_IDENTITY_PREF } from './git-identity-preferences';

const fmt = (i: Partial<GitIdentity>): string => i.name || i.email ? `${i.name ?? '?'} <${i.email ?? '?'}>` : '(not set)';

/** 设置界面里“Git 署名”的编辑器：姓名、邮箱两栏 + 当前生效值 / 缺省值 + Save / Restore default */
@injectable()
export class GitIdentityRenderer extends PreferenceLeafNodeRenderer<string, HTMLDivElement> {

    @inject(GitIdentityClient)
    protected readonly client!: GitIdentityClient;

    protected nameInput!: HTMLInputElement;
    protected emailInput!: HTMLInputElement;
    protected effective!: HTMLElement;
    protected message!: HTMLElement;

    protected createInteractable(parent: HTMLElement): void {
        const box = document.createElement('div');
        box.classList.add('lf-git-identity');
        this.interactable = box;
        parent.appendChild(box);
        const field = (label: string, cls: string, placeholder: string): HTMLInputElement => {
            const row = document.createElement('label');
            row.className = 'lf-git-identity-field';
            const span = document.createElement('span');
            span.textContent = label;
            const input = document.createElement('input');
            input.className = `theia-input ${cls}`;
            input.type = 'text';
            input.placeholder = placeholder;
            input.spellcheck = false;
            input.autocomplete = 'off';
            input.onkeydown = ev => { if (ev.key === 'Enter') { this.save(); } };
            row.append(span, input);
            box.appendChild(row);
            return input;
        };
        this.nameInput = field(nls.localize('lightningflow/git/name', 'Name'), 'lf-git-identity-name', DEFAULT_GIT_IDENTITY.name);
        this.emailInput = field(nls.localize('lightningflow/git/email', 'Email'), 'lf-git-identity-email', DEFAULT_GIT_IDENTITY.email);
        const buttons = document.createElement('div');
        buttons.className = 'lf-git-identity-buttons';
        const save = document.createElement('button');
        save.className = 'theia-button main lf-git-identity-save';
        save.textContent = nls.localize('lightningflow/git/save', 'Save');
        save.onclick = () => this.save();
        const reset = document.createElement('button');
        reset.className = 'theia-button secondary lf-git-identity-reset';
        reset.textContent = nls.localize('lightningflow/git/reset', 'Restore default');
        reset.onclick = () => this.reset();
        buttons.append(save, reset);
        this.effective = document.createElement('div');
        this.effective.className = 'lf-git-identity-info lf-git-identity-effective';
        const def = document.createElement('div');
        def.className = 'lf-git-identity-info lf-git-identity-default';
        def.textContent = nls.localize('lightningflow/git/default', 'Default: {0}', fmt(DEFAULT_GIT_IDENTITY));
        this.message = document.createElement('div');
        this.message.className = 'lf-git-identity-message';
        this.message.setAttribute('role', 'status');
        box.append(buttons, this.effective, def, this.message);
        this.refresh(true);
    }

    protected getFallbackValue(): string {
        return '';
    }

    protected doHandleValueChange(): void {
        this.updateInspection();
    }

    protected say(text: string, error = false): void {
        this.message.textContent = text;
        this.message.classList.toggle('lf-git-identity-error', error);
    }

    protected async refresh(fillInputs: boolean): Promise<void> {
        try {
            const s = await this.client.state();
            if (!s) {
                this.effective.textContent = nls.localize('lightningflow/git/noWorkspace', 'Open a workspace folder to set the commit identity.');
                return;
            }
            const shown = s.pending ?? { ...s.effective, ...s.local };
            this.effective.textContent = s.pending
                ? nls.localize('lightningflow/git/pending', 'Current: {0} (waiting for the repository: applied when you initialize it)', fmt(s.pending))
                : nls.localize('lightningflow/git/current', 'Current: {0}', fmt(s.effective));
            if (fillInputs) {
                this.nameInput.value = s.pending || s.local.name ? shown.name ?? '' : '';
                this.emailInput.value = s.pending || s.local.email ? shown.email ?? '' : '';
            }
        } catch (e) {
            this.say(String((e as Error)?.message ?? e), true);
        }
    }

    /** validateGitIdentity 返回英文原文（后端共用）；界面按原文映射到词条，未识别的原样显示 */
    protected localizeInvalid(bad: string): string {
        switch (bad) {
            case 'Name and email must be text.': return nls.localize('lightningflow/git/invalidText', 'Name and email must be text.');
            case 'Name must not be empty.': return nls.localize('lightningflow/git/invalidNameEmpty', 'Name must not be empty.');
            case 'Name must be one line of at most 128 characters, without control characters.': return nls.localize('lightningflow/git/invalidNameForm', 'Name must be one line of at most 128 characters, without control characters.');
            case 'Name must not contain < or >.': return nls.localize('lightningflow/git/invalidNameAngle', 'Name must not contain < or >.');
            case 'Email must not be empty.': return nls.localize('lightningflow/git/invalidEmailEmpty', 'Email must not be empty.');
            case 'Email must look like name@example.com (one line, no spaces).': return nls.localize('lightningflow/git/invalidEmailForm', 'Email must look like name@example.com (one line, no spaces).');
            default: return bad;
        }
    }

    protected async save(): Promise<void> {
        const name = this.nameInput.value;
        const email = this.emailInput.value;
        const bad = validateGitIdentity(name, email);
        if (bad) {
            this.say(this.localizeInvalid(bad), true);
            return;
        }
        try {
            const r = await this.client.save({ name, email });
            this.say(r.applied
                ? nls.localize('lightningflow/git/saved', 'Saved. New commits in this workspace use this identity.')
                : nls.localize('lightningflow/git/savedPending', 'Saved. This workspace has no repository yet; the identity is applied when you initialize it.'));
            await this.refresh(true);
        } catch (e) {
            this.say(String((e as Error)?.message ?? e), true);
        }
    }

    protected async reset(): Promise<void> {
        try {
            await this.client.reset();
            this.nameInput.value = '';
            this.emailInput.value = '';
            this.say(nls.localize('lightningflow/git/resetDone', 'Restored the default identity.'));
            await this.refresh(true);
        } catch (e) {
            this.say(String((e as Error)?.message ?? e), true);
        }
    }
}

@injectable()
export class GitIdentityRendererContribution extends PreferenceLeafNodeRendererContribution {
    static readonly ID = 'lightningphi-git-identity-renderer';
    id = GitIdentityRendererContribution.ID;

    canHandleLeafNode(node: Preference.LeafNode): number {
        return node.preferenceId === GIT_IDENTITY_PREF ? 100 : 0;
    }

    createLeafNodeRenderer(container: interfaces.Container): PreferenceNodeRenderer {
        return container.get(GitIdentityRenderer);
    }
}
