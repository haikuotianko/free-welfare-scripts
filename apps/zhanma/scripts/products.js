'use strict';

/**
 * 战马能量星球积分商城商品同步。
 *
 * 解包接口：GET /app/api/custom/getgoodlists?type=1
 *   - 响应：{ status: 1, count: 21, data: [...] }
 *   - 字段：id、title、photo、count、score、canex
 *   - 公开接口，不需要 safe
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { API_BASE, buildHeaders } = require('./common');

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function mapProduct(item) {
  const stock = numeric(item.count);
  return {
    externalId: String(item.id),
    name: item.title || '',
    description: '',
    imageUrl: item.photo || item.bigimg || null,
    pointsCost: numeric(item.score) ?? 0,
    stock,
    status: stock === null ? 'on_sale' : stock > 0 ? 'on_sale' : 'sold_out',
    limitPerUser: null,
    raw: item,
  };
}

async function fetchGoods(adapter) {
  const response = await adapter.request({
    method: 'GET',
    url: API_BASE + '/custom/getgoodlists',
    headers: buildHeaders(),
    query: { type: 1 },
    timeoutMs: 20000,
  });
  const result = response.data && typeof response.data === 'object' ? response.data : {};
  if (response.status !== 200 || Number(result.status) !== 1) {
    throw new Error(
      '读取积分商品失败：HTTP ' +
        response.status +
        ' status=' +
        result.status +
        ' ' +
        (result.msg || ''),
    );
  }
  return Array.isArray(result.data) ? result.data : [];
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const list = await fetchGoods(adapter);
    const products = list
      .map(mapProduct)
      .filter((product) => product.externalId && product.name && product.pointsCost > 0);

    const result = await ctx.products.sync(products, { deactivateMissing: true });
    return {
      ok: true,
      message: '同步积分商品 ' + products.length + ' 个',
      data: { total: products.length, ...result },
    };
  },
  __test: { mapProduct, numeric },
};
