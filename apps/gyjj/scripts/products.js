'use strict';

/**
 * 国乐酱酒积分商城商品同步。
 *
 * 接口来自解包 pages/user/score-shop/index.js：
 *   GET /product/list?type=2&size=20&current=1[&branchId=...]
 *   -> { code: 0, data: { records: [], current, size, total, pages } }
 *
 * 只同步积分商品（type=2，score>0），不下单/不兑换。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { GyjjTask } = require('./sign-in');

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function mapProduct(item) {
  const stock = numeric(item.stock ?? item.remainNum ?? item.inventory);
  return {
    externalId: String(item.id ?? item.productId ?? ''),
    name: item.name || '积分商品',
    description: item.subtitle || item.description || '',
    imageUrl: item.cover || item.img || null,
    pointsCost: numeric(item.score ?? item.scorePrice) ?? 0,
    cashCost: numeric(item.price),
    stock: stock === null ? null : stock,
    status: stock !== null && stock <= 0 ? 'sold_out' : 'on_sale',
    limitPerUser: numeric(item.limitBuy ?? item.limitNum),
    raw: item,
  };
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new GyjjTask(adapter);
    await task.ensureLogin();

    const query = { type: 2, size: 50, current: 1 };
    let result;
    try {
      result = await task.request('/product/list', { query });
    } catch (error) {
      if (error.name !== 'SessionExpiredError') throw error;
      ctx.log.info('登录态失效，重新登录后重试商品同步');
      await task.relogin();
      result = await task.request('/product/list', { query });
    }

    const data = result.data && typeof result.data === 'object' ? result.data : {};
    const list = Array.isArray(data.records)
      ? data.records
      : Array.isArray(data.list)
        ? data.list
        : [];
    const products = list
      .map(mapProduct)
      .filter((product) => product.externalId && product.pointsCost > 0);
    const synced = await ctx.products.sync(products, { deactivateMissing: true });

    return {
      ok: true,
      message: '同步积分商品 ' + products.length + ' 个',
      data: { total: products.length, ...synced },
    };
  },
  __test: { mapProduct },
};
