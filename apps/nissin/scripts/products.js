'use strict';

/**
 * 日清食品体验馆积分商城商品同步。
 *
 * 解包接口：
 *   GET  /product/category  -> data[] { attributeCode, displayName }
 *   POST /product           -> { pageSize, pageNum, category, orders: [] }
 *                              data { list: [...], total }
 *
 * 商品字段：id、displayName、point、mainImageUrl、currentStock、shelfTime。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { NissinTask } = require('./sign-in');

const PAGE_SIZE = 50;
const MAX_PAGES = 100;

function numeric(value, fallback = 0) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function toIso(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  const date = Number.isFinite(number) ? new Date(number) : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function imageOf(value) {
  if (!value) return null;
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const first = value.find((item) => item && item.url) || value[0];
    return (first && first.url) || null;
  }
  if (typeof value === 'object') return value.url || null;
  return null;
}

function mapProduct(item) {
  const stock = numeric(item.currentStock);
  return {
    externalId: String(item.id === undefined || item.id === null ? '' : item.id),
    name: item.displayName || item.productName || item.name || '积分商品',
    description: item.description || '',
    imageUrl: imageOf(item.mainImageUrl),
    pointsCost: numeric(item.point),
    cashCost: null,
    stock,
    status: stock > 0 ? 'on_sale' : 'sold_out',
    limitPerUser: null,
    startAt: null,
    endAt: toIso(item.shelfTime),
    raw: item,
  };
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new NissinTask(adapter);
    await task.ensureAuth();

    const categories = await task.request({ apiPath: '/product/category' });
    const codes = (Array.isArray(categories) ? categories : [])
      .map((item) => item && item.attributeCode)
      .filter(Boolean);
    if (!codes.length) codes.push('');

    const products = [];
    const seen = new Set();
    for (const category of codes) {
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const data = await task.request({
          method: 'POST',
          apiPath: '/product',
          body: {
            pageSize: PAGE_SIZE,
            pageNum: page,
            category,
            orders: [],
          },
        });
        const list = Array.isArray(data && data.list) ? data.list : [];
        for (const item of list) {
          if (!item) continue;
          const product = mapProduct(item);
          if (!product.externalId || !product.name || !product.pointsCost) continue;
          if (seen.has(product.externalId)) continue;
          seen.add(product.externalId);
          products.push(product);
        }
        const total = numeric(data && data.total, 0);
        if (!list.length) break;
        if (total && page * PAGE_SIZE >= total) break;
        if (!total && list.length < PAGE_SIZE) break;
      }
    }

    const sync = await ctx.products.sync(products, { deactivateMissing: true });
    ctx.log.info('日清积分商品同步完成：' + products.length + ' 个');
    return {
      ok: true,
      message: '同步积分商品 ' + products.length + ' 个',
      data: { total: products.length, ...sync },
    };
  },
  __test: { mapProduct, toIso, imageOf, numeric },
};
