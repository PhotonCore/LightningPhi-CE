import * as React from 'react';
import { Event } from '@theia/core/lib/common/event';

/**
 * Schematic 侧栏视图的附加分节（贡献点）：基础侧只列工作区里的 RTL、SPICE 网表和 Xschem 原理图；
 * 商业侧用它在文件列表上方补自己的分节（比如选中运行的设计原理图）。
 * 绑定：`bind(SchematicSection).toService(X)`；贡献点本身在基础装配模块里 bindContributionProvider。
 */
export const SchematicSection = Symbol('SchematicSection');
export interface SchematicSection {
    /** 分节的内容变了，视图需要重画 */
    readonly onDidChange: Event<void>;
    /** 视图显示时调用：贡献在这里重读自己的数据 */
    refresh(): void;
    /** 分节内容；没有内容返回 undefined */
    render(): React.ReactNode;
}
