import { strict as assert } from 'assert';
import { test } from 'node:test';
import { agentPreferenceSchema, agentSessionPreferenceSchema, createAgentPreferenceSchema, createAgentSessionPreferenceSchema } from './agent-preference-schema';
import { SESSION_CONTINUE_PREF, SESSION_TARGET_PREF } from './agent-session';
import { KNOWLEDGE_PREF } from './knowledge-protocol';

/** 公开版的设置项：不带商业版的内置知识来源；会话工作区的两项设置（含 epda 这类内部目标域）不在设置界面列出 */

test('知识库设置项：缺省没有来源（公开版没有 DSE 仓库文档 / workload 说明）；商业侧传进去的原样作缺省', () => {
    assert.deepEqual(agentPreferenceSchema.properties[KNOWLEDGE_PREF].default, []);
    assert.deepEqual(createAgentPreferenceSchema().properties[KNOWLEDGE_PREF].default, []);
    const given = [{ name: 'x', type: 'folder' as const, path: 'docs' }];
    assert.deepEqual(createAgentPreferenceSchema(given).properties[KNOWLEDGE_PREF].default, given);
    assert.ok(!/dse-docs|workload-notes/.test(JSON.stringify(agentPreferenceSchema)));
});

test('会话工作区设置：hidden 时两项都登记但不列在设置界面；缺省不隐藏', () => {
    const hidden = createAgentSessionPreferenceSchema(true).properties;
    assert.equal(hidden[SESSION_CONTINUE_PREF].hidden, true);
    assert.equal(hidden[SESSION_TARGET_PREF].hidden, true);
    assert.ok(hidden[SESSION_TARGET_PREF].enum?.includes('epda'), '取值不变：隐藏的是设置项，不是目标域本身');
    const shown = agentSessionPreferenceSchema.properties;
    assert.ok(!shown[SESSION_CONTINUE_PREF].hidden);
    assert.ok(!shown[SESSION_TARGET_PREF].hidden);
});
