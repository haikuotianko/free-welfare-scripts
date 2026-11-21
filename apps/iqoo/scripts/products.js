'use strict';

/**
 * iQOO 社区酷币商城商品同步（只读）。
 *
 * 解包接口：GET /api/v3/goods.list
 *   query { scope: 0, page, perPage, "filter[goodsType]": 0, "filter[saleStatus]": 2 }
 *   GET query 参与 HMAC 签名，key 需按字典序排序。
 *   响应 { Code: 0, Data: { list: [...] } }
 * 商品字段：id / goods_name / goods_images / goods_score / goods_stock /
 *          goods_sale_status / goods_type / is_auction / list_at
 *
 * 不登录也能拉列表（商城页游客可见），因此本脚本只做匿名签名请求。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxcf4266fbc9463132';
const PAGE_VERSION = '253';
const API_BASE = 'https://bbs-api.iqoo.com/api/';
const SIGN_SECRET = '2618194b0ebb620055e19cf9811d3c13';
const VISITOR_TTL_SECONDS = 365 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36 ' +
  'MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI MiniProgramEnv/Windows ' +
  'WindowsWechat/WMPF WindowsWechat(0x63090a13) UnifiedPCWindowsWechat(0xf254173b) XWEB/19027';

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function encodeValue(value) {
  return encodeURIComponent(String(value))
    .replace(/!/g, '%21')
    .replace(/'/g, '%27')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/\*/g, '%2A');
}

function encodeQuery(data) {
  return Object.keys(data || {})
    .sort()
    .filter((key) => data[key] !== undefined && data[key] !== null)
    .map((key) => encodeValue(key) + '=' + encodeValue(data[key]))
    .join('&');
}

function parseDate(value) {
  if (!value) return null;
  const date = new Date(String(value).replace(/-/g, '/'));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function imageUrl(item) {
  const list = item.goods_images;
  if (Array.isArray(list) && list.length && list[0]) return String(list[0]);
  return item.goods_image ? String(item.goods_image) : null;
}

function mapProduct(item) {
  const stock = numeric(item.goods_stock);
  const pointsCost = numeric(item.goods_score);
  const saleStatus = numeric(item.goods_sale_status);
  const auction = Boolean(item.is_auction);
  const onSale = !auction && saleStatus === 1;
  const startAt = parseDate(item.list_at);
  const endAt = parseDate(item.delist_at);
  const now = Date.now();
  const notStarted = startAt !== null && new Date(startAt).getTime() > now;
  const ended = endAt !== null && new Date(endAt).getTime() < now;
  return {
    externalId: String(item.id ?? item.goods_id ?? ''),
    name: item.goods_name || '酷币商品',
    description: item.goods_desc || item.goods_summary || '',
    imageUrl: imageUrl(item),
    pointsCost: pointsCost === null ? 0 : pointsCost,
    cashCost: null,
    stock,
    status:
      !onSale || notStarted || ended
        ? 'off_shelf'
        : stock !== null && stock <= 0
          ? 'sold_out'
          : 'on_sale',
    limitPerUser: null,
    startAt,
    endAt,
    raw: item,
  };
}

class GoodsClient {
  constructor(adapter) {
    this.a = adapter;
    this.visitor = '';
  }

  async initVisitor() {
    const cached = await this.a.cacheGet('visitor', null);
    if (cached && typeof cached === 'string' && cached.length >= 16) {
      this.visitor = cached;
      return;
    }
    this.visitor = this.a.ctx.crypto.randomBytes(16, 'hex');
    await this.a.cacheSet('visitor', this.visitor, VISITOR_TTL_SECONDS);
  }

  sign(path, query) {
    const timestamp = Math.floor(Date.now() / 1000);
    const raw =
      'GET&/api/' + path + '&' + query + '&&appid=1002&timestamp=' + timestamp;
    const signature = this.a.ctx.crypto.hmac('sha256', SIGN_SECRET, raw, 'base64');
    return 'IQOO-HMAC-SHA256 appid=1002,timestamp=' + timestamp + ',signature=' + signature;
  }

  async getGoods(page, perPage) {
    await this.initVisitor();
    const path = 'v3/goods.list';
    const params = {
      scope: 0,
      page,
      perPage,
      'filter[goodsType]': 0,
      'filter[saleStatus]': 2,
    };
    const query = encodeQuery(params);
    const response = await this.a.request({
      method: 'GET',
      url: API_BASE + path + '?' + query,
      headers: {
        Authorization: 'Bearer ',
        'X-Visitor': this.visitor,
        'X-Platform': 'mini',
        SIGN: this.sign(path, query),
        'Content-Nonce': '',
        'User-Agent': USER_AGENT,
        Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
      },
      timeoutMs: 20000,
    });

    const result = response.data || {};
    if (response.status !== 200 || Number(result.Code) !== 0) {
      throw new Error(
        '读取酷币商品失败：HTTP ' +
          response.status +
          ' ' +
          (result.Message || JSON.stringify(result).slice(0, 200)),
      );
    }
    return (result.Data && result.Data.list) || [];
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const client = new GoodsClient(adapter);
    const perPage = 100;
    const maxPages = 10;
    const list = [];

    for (let page = 1; page <= maxPages; page += 1) {
      const items = await client.getGoods(page, perPage);
      list.push(...items);
      if (items.length < perPage) break;
    }

    const products = list
      .map(mapProduct)
      .filter(
        (product) =>
          product.externalId &&
          product.name &&
          product.pointsCost > 0 &&
          !(product.raw && product.raw.is_auction),
      );
    const result = await ctx.products.sync(products, { deactivateMissing: false });

    ctx.log.info('酷币商品同步完成', { count: products.length });
    return {
      ok: true,
      message: '同步酷币商品 ' + products.length + ' 个',
      data: { total: products.length, ...result },
    };
  },
  __test: { encodeValue, encodeQuery, mapProduct, parseDate },
};
