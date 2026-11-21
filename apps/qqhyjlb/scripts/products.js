'use strict';

/**
 * 洽洽会员俱乐部积分商城商品同步（只读）。
 *
 * 解包接口：POST https://vip.qiaqiafood.com/mall/spu/search
 *   请求 form { pageSize, page, asc, groupId, tenantId, uid }
 *   响应 { status:"0", data:[...], count }
 * 商品字段：title / pointsPrice / salePrice / linePrice / headImg /
 *          skus[].stockNum / vipLevel / limitConfig.limitQuantity
 *
 * 该接口实测无需登录即可返回积分商品目录；这里不依赖 mobile/upms 会话。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxc72491b6cd007333';
const API_URL = 'https://vip.qiaqiafood.com/mall/spu/search';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/126.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) ' +
  'NetType/WIFI MiniProgramEnv/Windows WindowsWechat/WMPF';

function formBody(data) {
  return Object.entries(data || {})
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value == null ? '' : value)}`)
    .join('&');
}

function headers() {
  return {
    'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
    'User-Agent': USER_AGENT,
    Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/516/page-frame.html',
    from_env: 'app',
  };
}

function toNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function firstString(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      return String(value).trim();
    }
  }
  return '';
}

function stockOf(item) {
  const direct = toNumber(item.stockNum ?? item.stock);
  if (direct !== null) return direct;
  const skus = Array.isArray(item.skus) ? item.skus : [];
  if (skus.length) {
    return skus.reduce((total, sku) => total + (toNumber(sku && (sku.stockNum ?? sku.stock)) || 0), 0);
  }
  return 0;
}

function imageOf(item) {
  const images = Array.isArray(item.imgs) ? item.imgs : [];
  const firstImage = images[0] && typeof images[0] === 'object' ? images[0].url : images[0];
  return (
    firstString(item.headImg, item.mainImg, item.image, item.imageUrl, firstImage) || null
  );
}

function mapProduct(item) {
  const pointsCost = toNumber(item.pointsPrice ?? item.pointPrice ?? item.points);
  const cashCost = toNumber(item.salePrice ?? item.price);
  const stock = stockOf(item);
  const limit = item.limitConfig && item.limitConfig.limitQuantity;

  return {
    externalId: firstString(item.id, item.spuId, item.productId),
    name: firstString(item.title, item.name, item.spuName) || '积分商品',
    description: firstString(item.subTitle, item.subtitle, item.sellPoint, item.description),
    imageUrl: imageOf(item),
    pointsCost: pointsCost === null ? 0 : pointsCost,
    cashCost: cashCost === null || cashCost <= 0 ? null : cashCost,
    stock,
    status: stock > 0 ? 'on_sale' : 'sold_out',
    limitPerUser: toNumber(limit),
    raw: item,
  };
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const pageSize = 10;
    const maxPages = 20;
    const list = [];
    let total = null;

    for (let page = 1; page <= maxPages; page += 1) {
      const response = await adapter.request({
        method: 'POST',
        url: API_URL,
        headers: headers(),
        rawBody: formBody({
          pageSize,
          page,
          asc: 'false',
          groupId: '',
          tenantId: '1',
          uid: '',
        }),
        timeoutMs: 20000,
      });

      const data = response.data || {};
      if (response.status !== 200 || String(data.status) !== '0') {
        throw new Error(
          '查询积分商品失败：HTTP ' +
            response.status +
            ' ' +
            (data.msg || data.message || JSON.stringify(data).slice(0, 200)),
        );
      }

      const payload = data.data;
      const pageList = Array.isArray(payload)
        ? payload
        : Array.isArray(payload && payload.records)
          ? payload.records
          : Array.isArray(payload && payload.list)
            ? payload.list
            : Array.isArray(payload && payload.data)
              ? payload.data
              : [];
      list.push(...pageList);
      const count = toNumber(data.count ?? (payload && (payload.count || payload.total)));
      if (count !== null) total = count;
      if (pageList.length < pageSize || (total !== null && list.length >= total)) break;
    }

    if (total !== null && list.length < total) {
      throw new Error('积分商品未全部拉取（' + list.length + '/' + total + '），本次不同步');
    }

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
  __test: { mapProduct, stockOf, imageOf, formBody },
};
