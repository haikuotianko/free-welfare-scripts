'use strict';

/**
 * 麦富迪会员积分商城商品同步。
 *
 * 解包接口：GET /deepexi-dm-domain-integral/open-api/v1/pointsMall/list/{appId}
 * 请求参数：{ page, size, ordering, status: 1, version: '正式' }
 * 响应：{ code: 0, payload: { content: [...], totalPages } }
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { MfdTask } = require('./sign-in');

const MINI_APP_ID = 'wx278a2ed79c5182f8';
const API_PATH = '/deepexi-dm-domain-integral/open-api/v1/pointsMall/list/' + MINI_APP_ID;
const PAGE_SIZE = 20;
const MAX_PAGES = 100;

function numeric(value, fallback = 0) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function mapProduct(item) {
  const stock = numeric(item.remainingQuantityAll);
  const pointsCost = numeric(item.requiredPointsMin) || numeric(item.requiredPoints);
  return {
    externalId: String(item.id === undefined || item.id === null ? '' : item.id),
    name: item.activityName || item.name || '积分商品',
    description: item.activityDesc || item.description || '',
    imageUrl: item.imageMain || item.imageUrl || null,
    pointsCost,
    cashCost: null,
    stock,
    status: stock > 0 ? 'on_sale' : 'sold_out',
    limitPerUser: null,
    startAt: null,
    endAt: null,
    raw: item,
  };
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new MfdTask(adapter);
    await task.ensureAuth();

    const products = [];
    const seen = new Set();
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const result = await task.request({
        apiPath: API_PATH,
        params: {
          page,
          size: PAGE_SIZE,
          ordering: '',
          status: 1,
          commodityTypeOne: '',
          version: '正式',
        },
      });
      const payload = result.payload || result.data || {};
      const content = Array.isArray(payload.content)
        ? payload.content
        : Array.isArray(payload.list)
          ? payload.list
          : [];
      for (const item of content) {
        if (!item) continue;
        const product = mapProduct(item);
        if (!product.externalId || !product.name || !product.pointsCost) continue;
        if (seen.has(product.externalId)) continue;
        seen.add(product.externalId);
        products.push(product);
      }
      const totalPages = numeric(payload.totalPages, 0);
      if (!content.length) break;
      if (totalPages && page >= totalPages) break;
      if (!totalPages && content.length < PAGE_SIZE) break;
    }

    const sync = await ctx.products.sync(products, { deactivateMissing: true });
    ctx.log.info('麦富迪积分商品同步完成：' + products.length + ' 个');
    return {
      ok: true,
      message: '同步积分商品 ' + products.length + ' 个',
      data: { total: products.length, ...sync },
    };
  },
  __test: { mapProduct, numeric },
};
