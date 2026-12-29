import { nls } from '@theia/core/lib/common/nls';
import { PreferenceDataProperty, PreferenceSchema } from '@theia/core/lib/common/preferences/preference-schema';
import { SESSION_CONTINUE_DEFAULT, SESSION_CONTINUE_MODES, SESSION_CONTINUE_PREF, SESSION_TARGETS, SESSION_TARGET_DEFAULT, SESSION_TARGET_PREF } from './agent-session';
import { KNOWLEDGE_PREF, KnowledgeSource } from './knowledge-protocol';

/**
 * 知识库设置项的架构。缺省值由调用方给：公开版为空（用户自己加文件夹 / MCP 来源）；
 * 商业侧装配（lightningphi-pro-frontend-module.ts）传入 DSE 仓库文档、workload 说明两个内置来源。
 */
export function createAgentPreferenceSchema(defaultSources: KnowledgeSource[] = []): PreferenceSchema {
    return {
        properties: {
            [KNOWLEDGE_PREF]: {
                type: 'array',
                default: defaultSources as unknown as PreferenceDataProperty['default'],
                markdownDescription: nls.localize('lightningflow/agent/knowledgePrefDescription', 'Knowledge sources (RAG) for LightningAgent™. `folder`: a workspace folder indexed by the IDE '
                    + '(`path` relative to the workspace root, `extensions` default `[".md"]`), searched by keyword (BM25); `mcp`: a vector store served by an MCP server '
                    + '(`server`; `tool` is the search tool to call, `queryArg` the name of its query argument, default `query`, `args` extra fixed arguments).'),
                items: {
                    type: 'object',
                    properties: {
                        name: { type: 'string' },
                        type: { type: 'string', enum: ['folder', 'mcp'] },
                        path: { type: 'string' },
                        server: { type: 'string' },
                        extensions: { type: 'array', items: { type: 'string' } },
                        tool: { type: 'string' },
                        queryArg: { type: 'string' },
                        args: { type: 'object' },
                        description: { type: 'string' },
                    },
                    required: ['name', 'type'],
                },
            },
        },
    };
}

export const agentPreferenceSchema: PreferenceSchema = createAgentPreferenceSchema();

/**
 * 会话工作区的设置项。hidden = 不在设置界面列出（仍注册，读到的是缺省值）：公开版没有会话工作区（accel-dse 的 session.py 不随公开版），
 * 这两项（含 epda 这类内部目标域）对用户没有意义，由装配模块在没有商业绑定时传 true。
 */
export function createAgentSessionPreferenceSchema(hidden = false): PreferenceSchema {
    return {
        properties: {
            [SESSION_CONTINUE_PREF]: {
                hidden,
                type: 'string',
                enum: [...SESSION_CONTINUE_MODES],
                default: SESSION_CONTINUE_DEFAULT,
                enumDescriptions: [
                    nls.localize('lightningflow/session/prefAuto', 'Create a session workspace automatically, without asking, when a chat is about to write files in the shared workspace.'),
                    nls.localize('lightningflow/session/prefAsk', 'Ask once per chat when it is about to write files in the shared workspace (with the option to stay).'),
                    nls.localize('lightningflow/session/prefAlways', 'Always continue in a new session workspace, asking which domain it is for.'),
                ],
                markdownDescription: nls.localize('lightningflow/session/pref',
                    'What LightningAgent™ chats do when they are about to write files while the shared default workspace is open. '
                    + 'A read-only chat never opens a new workspace. The commands {0} and {1} work in either case.',
                    '`lightningflow.session.open`', '`lightningflow.session.list`'),
            },
            [SESSION_TARGET_PREF]: {
                hidden,
                type: 'string',
                enum: [...SESSION_TARGETS],
                default: SESSION_TARGET_DEFAULT,
                markdownDescription: nls.localize('lightningflow/session/prefTarget',
                    'Domain of the session workspace that is created automatically (see {0}). It decides which spec files are copied into the workspace.',
                    `\`${SESSION_CONTINUE_PREF}\``),
            },
        },
    };
}

export const agentSessionPreferenceSchema: PreferenceSchema = createAgentSessionPreferenceSchema();

