import * as React from 'react';

/**
 * Home 左列的一张入口卡片。基础侧只有“创建新设计”和“最近的工作区”；
 * 其余卡片由各视图所在的装配模块经 HomeCardContribution 补进，`module` 没有视图登记时不显示。
 */
export interface HomeCard {
    id: string;
    /** 在“创建”（0）与“最近的工作区”（之后）之间的顺序，小的靠前 */
    order: number;
    /** 所属的流程模块 id；该模块没有视图登记时不显示 */
    module?: string;
    render(open: (module: string) => Promise<void>): React.ReactNode;
}

export const HomeCardContribution = Symbol('HomeCardContribution');
export interface HomeCardContribution {
    cards: HomeCard[];
}

/** Home 左列的卡片：只留所属模块有视图登记的，按 order 排 */
export function selectCards(contributions: readonly HomeCardContribution[], available: (id: string) => boolean): HomeCard[] {
    return contributions.flatMap(c => c.cards).filter(c => !c.module || available(c.module)).sort((a, b) => a.order - b.order);
}
