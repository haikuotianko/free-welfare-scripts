'use strict';

/**
 * 风云再起北京奇豆商品同步。
 *
 * 解包接口：POST /min/min-homePage/choice_goods_list
 * 商品字段：goodsId/goodsImg/goodsName/goodsDesc/integral/stock/totalLimit
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { FyzqTask, TokenExpiredError } = require('./sign-in');

function mapProduct(item) {
  const price = Number(item.discountIntegral) > 0
    ? Number(item.discountIntegral)
    : Number(item.integral ?? 0);
  const stock = Number(item.stock);
  return {
    externalId: String(item.goodsId || ''),
    name: item.goodsName || '奇豆商品',
    description: [item.goodsDesc, item.ruleDesc].filter(Boolean).join('\n'),
    imageUrl: item.goodsImg || null,
    pointsCost: Number.isFinite(price) ? price : 0,
    stock: Number.isFinite(stock) ? stock : null,
    status: Number.isFinite(stock) && stock <= 0 ? 'sold_out' : 'on_sale',
    limitPerUser: item.totalLimit ?? null,
    startAt: null,
    endAt: null,
    raw: item,
  };
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new FyzqTask(adapter);

    const cache = await adapter.cacheGet('auth', {});
    if (cache && cache.token) {
      task.token = String(cache.token);
      ctx.log.info('使用缓存 token');
    }

    async function query() {
      if (!task.token) await task.login();
      const result = await task.appletPost(
        '/min/min-homePage/choice_goods_list',
        { cityName: '' },
        task.token,
      );
      if (String(result.code) !== '1') {
        const message = String(result.message || '');
        if (/登录|token|过期|失效/i.test(message)) {
          throw new TokenExpiredError(message);
        }
        throw new Error(message || '积分商品查询失败');
      }
      return Array.isArray(result.data) ? result.data : [];
    }

    let list;
    try {
      list = await query();
    } catch (error) {
      if (!(error instanceof TokenExpiredError)) throw error;
      ctx.log.warn('token 失效，重新登录');
      task.token = '';
      await task.login();
      list = await query();
    }

    const products = list
      .map(mapProduct)
      .filter((product) => product.externalId && product.name && product.pointsCost > 0);
    const result = await ctx.products.sync(products, { deactivateMissing: true });

    return {
      ok: true,
      message: '同步奇豆商品 ' + products.length + ' 个',
      data: { total: products.length, ...result },
    };
  },
  __test: { mapProduct },
};
