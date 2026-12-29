/** 顶栏 logo 右边的产品版本。缺省是社区版：取本扩展的包版本；专业版 / XZ 的装配模块绑定自己的发布版本号（ 第 4 条） */
export const ProductRelease = Symbol('ProductRelease');

export const CE_PRODUCT_RELEASE = `v${(require('../../package.json') as { version: string }).version}`;
