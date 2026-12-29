/** LightningPhi 的菱形标记（沿用 webui 的 ◆），顶栏和 favicon 共用这一个形状。拿到公司 logo 后替换这里 */
export const LOGO_PATH = 'M10 1.5 L18.5 10 L10 18.5 L1.5 10 Z';
export const LOGO_VIEWBOX = '0 0 20 20';

/** favicon：深色圆角底 + 青色菱形，浅色、深色的浏览器标签栏上都看得清。纯几何图形，不含文字与第三方标识 */
export const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${LOGO_VIEWBOX}">`
    + '<rect width="20" height="20" rx="4" fill="#0a0d12"/>'
    + `<path d="${LOGO_PATH}" transform="translate(10 10) scale(0.72) translate(-10 -10)" fill="#33e0e0"/></svg>`;

/** 服务端给的 favicon 路径：浏览器不等页面脚本注入图标就会先请求 /favicon.ico，没有会留下一条 404 */
export const FAVICON_PATHS = ['/favicon.ico', '/favicon.svg'];
