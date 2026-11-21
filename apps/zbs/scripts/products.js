'use strict';

/**
 * 植白说积分商城商品 / 积分兑换券同步。
 *
 * 解包接口：GET /demo/wx/goods/integralShopList
 *   - 响应：{ errno: 0, data: { goodsList: [], couponList: [], adList: [] } }
 *   - goodsList 字段：id、goodsName、brief、picUrl、leftNumber、totalNumber、integralPrice
 *   - couponList 字段：id、name、desc、image、limit、integralPrice
 *   - 公开接口，不需要 X-Dts-Token
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const API_BASE = 'https://www.kozbs.com/demo/wx/';
const PAGE_VERSION = '171';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI ' +
  'MiniProgramEnv/Windows WindowsWechat/WMPF WindowsWechat(0x63090a13) ' +
  'UnifiedPCWindowsWechat(0xf254173b) XWEB/19027';

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function mapGoods(item) {
  const stock = numeric(item.leftNumber);
  return {
    externalId: 'goods:' + String(item.id),
    name: item.goodsName || item.name || '',
    description: item.brief || '',
    imageUrl: item.picUrl || item.picUrl2 || null,
    pointsCost: numeric(item.integralPrice) ?? 0,
    stock,
    status: stock === null ? 'on_sale' : stock > 0 ? 'on_sale' : 'sold_out',
    limitPerUser: null,
    raw: item,
  };
}

function mapCoupon(item) {
  return {
    externalId: 'coupon:' + String(item.id),
    name: item.name || '',
    description: item.desc || '',
    imageUrl: item.image || item.shareUrl || null,
    pointsCost: numeric(item.integralPrice) ?? 0,
    stock: null,
    status: 'on_sale',
    limitPerUser: numeric(item.limit),
    raw: item,
  };
}

async function fetchShop(adapter) {
  const response = await adapter.request({
    method: 'GET',
    url: API_BASE + 'goods/integralShopList',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
      Accept: '*/*',
      Referer: 'https://servicewechat.com/wx6b6c5243359fe265/' + PAGE_VERSION + '/page-frame.html',
      xweb_xhr: '1',
    },
    timeoutMs: 20000,
  });
  const result = response.data && typeof response.data === 'object' ? response.data : {};
  if (response.status !== 200 || Number(result.errno) !== 0) {
    throw new Error(
      '读取积分商城失败：HTTP ' +
        response.status +
        ' errno=' +
        result.errno +
        ' ' +
        (result.errmsg || ''),
    );
  }
  return result.data && typeof result.data === 'object' ? result.data : {};
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const data = await fetchShop(adapter);
    const goods = (Array.isArray(data.goodsList) ? data.goodsList : []).map(mapGoods);
    const coupons = (Array.isArray(data.couponList) ? data.couponList : []).map(mapCoupon);
    const products = [...goods, ...coupons].filter(
      (product) => product.externalId && product.name && product.pointsCost > 0,
    );

    const result = await ctx.products.sync(products, { deactivateMissing: true });
    const message =
      '同步积分商品 ' + goods.length + ' 个、积分兑换券 ' + coupons.length + ' 张';

    return {
      ok: true,
      message,
      data: {
        goods: goods.length,
        coupons: coupons.length,
        total: products.length,
        ...result,
      },
    };
  },
  __test: { mapGoods, mapCoupon, numeric },
};
