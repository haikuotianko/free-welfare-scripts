'use strict';

/**
 * 爱玛会员俱乐部积分商品同步。
 *
 * 解包接口：POST /aima/wxclient/product/awards/deploy_up:search
 * 请求：{ productStoreStatus: 1, pageIndex, pageSize }
 * 响应：recordList[]
 */

const { createAima } = require('./common');

function toIso(value) {
  if (!value) return null;
  const text = String(value).trim();
  if (!text) return null;
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(text)
    ? text + 'T00:00:00+08:00'
    : text;
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function mapProduct(item) {
  const skus = Array.isArray(item.skuIdList) ? item.skuIdList : [];
  const stock = skus.length
    ? skus.reduce((total, sku) => total + Number(sku.remainingNum || 0), 0)
    : Number(item.stock ?? 0);
  const pictures = Array.isArray(item.productPicDTOList) ? item.productPicDTOList : [];
  const main = pictures.find((picture) => picture.picType === 'MAIN') || pictures[0] || {};
  const condition = item.conditionDTO || {};

  return {
    externalId: String(item.id ?? item.productId ?? item.awardId ?? ''),
    name: item.mallDisplayName || item.productName || item.name || '积分商品',
    description: item.description || item.mallDescription || '',
    imageUrl: item.picUrl || main.url || item.productPicUrl || null,
    pointsCost: Number(item.storePoint ?? item.pointValue ?? 0),
    stock,
    status: stock > 0 ? 'on_sale' : 'sold_out',
    limitPerUser: condition.cnt ?? item.dayCusLimitCnt ?? null,
    startAt: toIso(condition.startDate || item.startDate),
    endAt: toIso(condition.endDate || item.endDate),
    raw: item,
  };
}

module.exports = {
  async run(ctx) {
    const aima = createAima(ctx);
    await aima.ensureToken();
    const response = await aima.request('product/awards/deploy_up:search', {
      method: 'POST',
      body: { productStoreStatus: 1, pageIndex: 1, pageSize: 50 },
    });
    if (response.status !== 200 || response.data.code !== 200) {
      throw new Error('读取积分商品失败：HTTP ' + response.status);
    }

    const list = response.data.recordList || response.data.data?.recordList || [];
    const products = list
      .filter((item) => item && Number(item.storePoint) > 0)
      .map(mapProduct)
      .filter((product) => product.externalId && product.name && product.pointsCost > 0);
    const result = await ctx.products.sync(products, { deactivateMissing: true });

    return {
      ok: true,
      message: '同步积分商品 ' + products.length + ' 个',
      data: { total: products.length, ...result },
    };
  },
  __test: { mapProduct, toIso },
};
