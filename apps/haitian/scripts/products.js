'use strict';

/**
 * 海天美味馆积分商品同步（只读）。
 *
 * 解包接口：GET /point/goods/list
 *   请求 query { pageNo, pageSize }（注意不是 page/pageNum）
 *   响应 { data:[...], page_no, page_size, data_total }
 * 商品字段：goods_id / goods_name / need_point / need_money /
 *          goods_cover / middle_pic / small_pic / quantity / enable_quantity /
 *          is_quota / quota_num / market_enable / online_time / under_time
 *
 * 该接口实测无需登录即可返回商品目录；这里不依赖 token，失败面更小。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx7a890ea13f50d7b6';
const PAGE_VERSION = '772';
const API_BASE = 'https://cmallapi.xkmm.cn/buyer-api';
const USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_7_15 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.70(0x1800462d) NetType/WIFI Language/zh_CN';

function toNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function unixToIso(value) {
  const seconds = toNumber(value);
  if (seconds === null || seconds <= 0) return null;
  return new Date(seconds * 1000).toISOString();
}

function coverUrl(item) {
  const direct = item.middle_pic || item.small_pic;
  if (direct) return String(direct);
  if (!item.goods_cover) return null;
  if (Array.isArray(item.goods_cover)) {
    return item.goods_cover[0] ? String(item.goods_cover[0]) : null;
  }
  try {
    const list = JSON.parse(String(item.goods_cover));
    return Array.isArray(list) && list[0] ? String(list[0]) : null;
  } catch {
    return null;
  }
}

function mapProduct(item) {
  const stock = toNumber(item.enable_quantity ?? item.quantity) ?? 0;
  const cashCost = toNumber(item.need_money);
  const limit = item.is_quota ? toNumber(item.quota_num) : null;
  const onSale =
    item.market_enable === 1 || item.market_enable === '1' || item.market_enable === true;
  const notStarted = item.online_time && Number(item.online_time) * 1000 > Date.now();
  const ended = item.under_time && Number(item.under_time) * 1000 < Date.now();

  return {
    externalId: String(item.goods_id ?? item.goods_code ?? ''),
    name: item.goods_name || '积分商品',
    description: item.under_message || '',
    imageUrl: coverUrl(item),
    pointsCost: toNumber(item.need_point) ?? 0,
    cashCost: cashCost === null || cashCost <= 0 ? null : cashCost,
    stock,
    status:
      !onSale || item.delete_time || notStarted || ended
        ? 'off_shelf'
        : stock > 0
          ? 'on_sale'
          : 'sold_out',
    limitPerUser: limit,
    startAt: unixToIso(item.online_time),
    endAt: unixToIso(item.under_time),
    raw: item,
  };
}

function headers() {
  return {
    Accept: 'application/json, text/plain, */*',
    'User-Agent': USER_AGENT,
    Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
  };
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const pageSize = 50;
    const maxPages = 20;
    const list = [];
    let total = null;

    for (let pageNo = 1; pageNo <= maxPages; pageNo += 1) {
      const response = await adapter.request({
        method: 'GET',
        url: API_BASE + '/point/goods/list',
        headers: headers(),
        query: { pageNo, pageSize },
        timeoutMs: 20000,
      });

      const data = response.data || {};
      if (response.status !== 200 || (data.code && !['200', '0'].includes(String(data.code)))) {
        throw new Error(
          '读取积分商品失败：HTTP ' +
            response.status +
            ' ' +
            (data.message || data.msg || JSON.stringify(data).slice(0, 200)),
        );
      }

      const pageList = Array.isArray(data.data) ? data.data : [];
      list.push(...pageList);
      const count = toNumber(data.data_total);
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
  __test: { mapProduct, coverUrl, unixToIso },
};
