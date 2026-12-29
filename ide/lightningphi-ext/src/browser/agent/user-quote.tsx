import * as React from 'react';
import { nls } from '@theia/core/lib/common/nls';
import { RequirementItem } from '../../common/requirements';

/** 需求项旁边的「用户原话」；quote_unverified 的项带醒目标记 */
export function UserQuote(props: { item: RequirementItem }): React.ReactElement | null {
    const { item } = props;
    const message = item.source?.message;
    if (!message) {
        return null;
    }
    return <span className='lf-user-quote' title={message}>
        <q className='lf-user-quote-text'>{message}</q>
        {item.quote_unverified && <span className='lf-quote-unverified' data-quote-unverified='true'
            title={nls.localize('lightningflow/agent/quoteUnverifiedTooltip', 'The quote is the user\'s own words, but this value is not a number, so it could not be checked against it automatically. Compare them yourself before accepting.')}>
            <span className='codicon codicon-warning' /> {nls.localize('lightningflow/agent/quoteUnverified', 'unverified')}
        </span>}
    </span>;
}
