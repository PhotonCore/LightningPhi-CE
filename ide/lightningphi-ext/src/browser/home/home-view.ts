import { ViewRegistration } from '../view-registration';
import { HomeWidget } from './home-widget';

export const HOME_VIEW_ID = 'lightningflow:home';

/** Home：导航栏第一项；主区域里的 Home 标签页归它 */
export const homeView: ViewRegistration = {
    id: 'home',
    viewId: HOME_VIEW_ID,
    order: 0,
    match: w => w instanceof HomeWidget,
};
