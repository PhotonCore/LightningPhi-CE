import { inject, injectable, interfaces } from '@theia/core/shared/inversify';
import { codiconArray } from '@theia/core/lib/browser';
import { nls } from '@theia/core/lib/common/nls';
import { LanguageModelRegistry } from '@theia/ai-core';
import { PreferenceLeafNodeRenderer, PreferenceNodeRenderer } from '@theia/preferences/lib/browser/views/components/preference-node-renderer';
import { PreferenceLeafNodeRendererContribution } from '@theia/preferences/lib/browser/views/components/preference-node-renderer-creator';
import { Preference } from '@theia/preferences/lib/browser/util/preference-types';
import { AI_DEFAULT_MODEL_PREF, AI_ENDPOINTS_PREF, AiEndpoint, endpointModelId, normalizeEndpoints } from '../../common/ai-endpoints';

type EndpointValue = Array<{ name: string; url: string; apiKey?: string; models: string[] }>;

/**
 * 设置界面里「模型端点」的编辑器（epda-ui：设置里可增删多个端点）：每个端点一块，填名称、Base URL、API key（密码框，可显示）、模型（逗号分隔）；
 * 改完（失焦 / 回车）写回用户设置。Theia 对「对象数组」只给「在 settings.json 中编辑」，所以自己画
 */
@injectable()
export class AiEndpointsRenderer extends PreferenceLeafNodeRenderer<EndpointValue, HTMLDivElement> {

    protected createInteractable(parent: HTMLElement): void {
        const box = document.createElement('div');
        box.classList.add('lf-ai-endpoints');
        this.interactable = box;
        parent.appendChild(box);
        // The rows are not redrawn while typing (that would lose the cursor), so the title and the model ids of a card go stale:
        // redraw once focus has left the editor.
        box.addEventListener('focusout', e => {
            if (!box.contains(e.relatedTarget as Node | null)) {
                setTimeout(() => { if (!box.contains(document.activeElement)) { this.renderRows(); } });
            }
        });
        this.renderRows();
    }

    protected getFallbackValue(): EndpointValue {
        return [];
    }

    protected doHandleValueChange(): void {
        this.updateInspection();
        // 正在输入时不重画（会丢光标）；失焦写回后再同步
        if (!this.interactable.contains(document.activeElement)) {
            this.renderRows();
        }
        this.updateModificationStatus();
    }

    protected current(): AiEndpoint[] {
        return normalizeEndpoints(this.getValue() ?? this.getDefaultValue());
    }

    protected save(list: AiEndpoint[]): void {
        this.setPreferenceImmediately(list.map(e => ({ name: e.name, url: e.url, ...(e.apiKey ? { apiKey: e.apiKey } : {}), models: e.models })));
    }

    protected renderRows(): void {
        const box = this.interactable;
        box.textContent = '';
        const list = this.current();
        list.forEach((e, i) => box.appendChild(this.renderEndpoint(list, e, i)));
        const add = document.createElement('button');
        add.className = 'theia-button secondary lf-ai-endpoint-add';
        add.textContent = nls.localize('lightningflow/ai/addEndpoint', 'Add endpoint');
        add.onclick = () => {
            this.save([...this.current(), { name: `endpoint${list.length + 1}`, url: '', models: [] }]);
            setTimeout(() => this.renderRows());
        };
        box.appendChild(add);
    }

    protected renderEndpoint(list: AiEndpoint[], e: AiEndpoint, index: number): HTMLElement {
        const card = document.createElement('div');
        card.className = 'lf-ai-endpoint';
        const update = (patch: Partial<AiEndpoint>) => {
            const next = this.current();
            next[index] = { ...next[index], ...patch };
            this.save(next);
        };
        const field = (label: string, value: string, placeholder: string, onChange: (v: string) => void, password = false): HTMLElement => {
            const row = document.createElement('label');
            row.className = 'lf-ai-endpoint-field';
            const span = document.createElement('span');
            span.textContent = label;
            const input = document.createElement('input');
            input.className = 'theia-input';
            input.type = password ? 'password' : 'text';
            input.value = value;
            input.placeholder = placeholder;
            input.spellcheck = false;
            input.autocomplete = 'off';
            input.onchange = () => onChange(input.value.trim());
            input.onkeydown = ev => { if (ev.key === 'Enter') { input.blur(); } };
            row.append(span, input);
            if (password) {
                const eye = document.createElement('span');
                eye.classList.add(...codiconArray('eye'), 'lf-ai-endpoint-eye');
                eye.title = nls.localize('lightningflow/ai/showKey', 'Show / hide the key');
                eye.onclick = () => { input.type = input.type === 'password' ? 'text' : 'password'; };
                row.appendChild(eye);
            }
            return row;
        };
        const head = document.createElement('div');
        head.className = 'lf-ai-endpoint-head';
        const title = document.createElement('b');
        title.textContent = e.name || nls.localize('lightningflow/ai/unnamed', '(unnamed)');
        const remove = document.createElement('span');
        remove.classList.add(...codiconArray('trash'), 'lf-ai-endpoint-remove');
        remove.title = nls.localize('lightningflow/ai/removeEndpoint', 'Remove this endpoint');
        remove.onclick = () => {
            this.save(this.current().filter((_, i) => i !== index));
            setTimeout(() => this.renderRows());
        };
        head.append(title, remove);
        card.append(head,
            field(nls.localize('lightningflow/ai/name', 'Name'), e.name, 'kimi', v => update({ name: v.replace(/[\s/]+/g, '-') })),
            field(nls.localize('lightningflow/ai/url', 'Base URL'), e.url, 'https://api.kimi.com/coding/v1', v => update({ url: v })),
            field(nls.localize('lightningflow/ai/apiKey', 'API key'), e.apiKey ?? '', 'sk-…', v => update({ apiKey: v || undefined }), true),
            field(nls.localize('lightningflow/ai/models', 'Models'), e.models.join(', '), 'kimi-for-coding, k3',
                v => update({ models: v.split(',').map(m => m.trim()).filter(Boolean) })));
        if (e.name && e.models.length) {
            const ids = document.createElement('div');
            ids.className = 'lf-ai-endpoint-ids';
            ids.textContent = nls.localize('lightningflow/ai/modelIds', 'Model ids: {0}', e.models.map(m => endpointModelId(e, m)).join(', '));
            card.appendChild(ids);
        }
        return card;
    }
}

@injectable()
export class AiEndpointsRendererContribution extends PreferenceLeafNodeRendererContribution {
    static readonly ID = 'lightningphi-ai-endpoints-renderer';
    id = AiEndpointsRendererContribution.ID;

    canHandleLeafNode(node: Preference.LeafNode): number {
        return node.preferenceId === AI_ENDPOINTS_PREF ? 100 : 0;
    }

    createLeafNodeRenderer(container: interfaces.Container): PreferenceNodeRenderer {
        return container.get(AiEndpointsRenderer);
    }
}

/**
 * 缺省模型的下拉框：列出 Theia 里已注册的全部语言模型（Ollama、各端点的……），外加端点里写了、还没注册上的模型。
 * 空项表示沿用 AI 设置里的模型
 */
@injectable()
export class AiDefaultModelRenderer extends PreferenceLeafNodeRenderer<string, HTMLSelectElement> {

    @inject(LanguageModelRegistry)
    protected readonly models!: LanguageModelRegistry;

    protected createInteractable(parent: HTMLElement): void {
        const select = document.createElement('select');
        select.className = 'theia-select lf-ai-default-model';
        select.onchange = () => this.setPreferenceImmediately(select.value);
        this.interactable = select;
        parent.appendChild(select);
        this.fill();
        this.models.onChange(() => this.fill());
    }

    protected getFallbackValue(): string {
        return '';
    }

    protected doHandleValueChange(): void {
        this.updateInspection();
        this.fill();
        this.updateModificationStatus();
    }

    protected async fill(): Promise<void> {
        const select = this.interactable;
        const value = this.getValue() ?? '';
        const registered = (await this.models.getLanguageModels()).map(m => m.id);
        const fromEndpoints = normalizeEndpoints(this.preferenceService.get(AI_ENDPOINTS_PREF, [])).flatMap(e => e.models.map(m => endpointModelId(e, m)));
        const ids = [...new Set([...fromEndpoints, ...registered, ...(value ? [value] : [])])].sort();
        select.textContent = '';
        const keep = document.createElement('option');
        keep.value = '';
        keep.textContent = nls.localize('lightningflow/ai/keepModel', '(keep the model from the AI settings)');
        select.appendChild(keep);
        for (const id of ids) {
            const o = document.createElement('option');
            o.value = id;
            o.textContent = id;
            select.appendChild(o);
        }
        select.value = value;
    }
}

@injectable()
export class AiDefaultModelRendererContribution extends PreferenceLeafNodeRendererContribution {
    static readonly ID = 'lightningphi-ai-default-model-renderer';
    id = AiDefaultModelRendererContribution.ID;

    canHandleLeafNode(node: Preference.LeafNode): number {
        return node.preferenceId === AI_DEFAULT_MODEL_PREF ? 100 : 0;
    }

    createLeafNodeRenderer(container: interfaces.Container): PreferenceNodeRenderer {
        return container.get(AiDefaultModelRenderer);
    }
}
