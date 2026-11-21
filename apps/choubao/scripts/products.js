'use strict';

/**
 * 臭宝乐园积分商城商品同步（只读）。
 *
 * 解包 pages/pointsMall/index.js + chunk_25.webview.js：
 *   POST /goods/v1/goodsProduct/list?pageNo=N&pageSize=10
 *   body { name, type }，响应 { status:200, data:[...], page:{ total } }
 *   商品字段：id / skuName / coins / discountCoins / stockQty / img / canBuy / type
 *
 * 与签到共用缓存键 auth（Authorization: "Bearer" + token，无空格）。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx2206cca563f6f937';
const API_BASE = 'https://cb-bags-slb.weinian.com.cn';
const CACHE_TTL_SECONDS = 7 * 86400;
const PAGE_SIZE = 10;
const MAX_PAGES = 50;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI ' +
  'MiniProgramEnv/Windows WindowsWechat/WMPF WindowsWechat(0x63090a13) ' +
  'UnifiedPCWindowsWechat(0xf254173b) XWEB/19027';

class ApiError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
  }
}

class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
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

function normalizeToken(value) {
  return String(value || '').replace(/^Bearer\s*/i, '');
}

function isTokenMessage(message) {
  return /token|登录|授权|失效|过期|401|403|请重新登录/i.test(String(message || ''));
}

class ChoubaoCatalog {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
  }

  headers() {
    const headers = {
      accept: '*/*',
      'accept-language': 'zh-CN,zh;q=0.9',
      'content-type': 'application/json',
      'user-agent': USER_AGENT,
    };
    if (this.token) headers.authorization = 'Bearer' + this.token;
    return headers;
  }

  async request(path, options = {}) {
    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        baseURL: API_BASE,
        path,
        headers: this.headers(),
        body: options.body === undefined ? {} : options.body,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code);
    }

    const result = response.data && typeof response.data === 'object' ? response.data : {};
    const status = numeric(result.status);
    const message = String(
      result.msg || result.message || JSON.stringify(result).slice(0, 200) || 'HTTP ' + response.status,
    );

    if (response.status === 401 || response.status === 403 || status === 401 || status === 403) {
      throw new SessionExpiredError(message);
    }
    if (response.status !== 200) {
      throw new ApiError('HTTP ' + response.status + '：' + message, response.status);
    }
    if (status !== 200) {
      if (isTokenMessage(message)) throw new SessionExpiredError(message);
      throw new ApiError(message, status);
    }
    return result;
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (cached && cached.token) {
      this.token = normalizeToken(cached.token);
      return true;
    }
    return false;
  }

  async saveCache() {
    if (!this.token) return;
    await this.a.cacheSet(
      'auth',
      { token: this.token, updatedAt: new Date().toISOString() },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    await this.a.cacheDelete('auth');
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const result = await this.request('/bff/v1/auth/wechatLogin', {
      body: { loginCode: code },
    });
    const data = result.data;
    const token = normalizeToken(
      typeof data === 'string' ? data : data && (data.token || data.tokenValue || data.accessToken),
    );
    if (!token) throw new ApiError('登录响应缺少 token');
    this.token = token;
    await this.saveCache();
  }

  async fetchPage(pageSize) {
    // 小程序 pointsMall 的 onReachBottom 固定 pageNo=1、逐次加大 pageSize，
    // 这里保持同样行为，避免依赖服务端 pageNo 分页。
    return this.request(
      '/goods/v1/goodsProduct/list?pageNo=1&pageSize=' + pageSize,
      { body: { name: '', type: null } },
    );
  }

  async listAll() {
    const list = [];
    let total = null;
    let pageSize = PAGE_SIZE;

    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const result = await this.fetchPage(pageSize);
      const rows = Array.isArray(result.data) ? result.data : [];
      list.length = 0;
      list.push(...rows);
      const pageInfo = result.page && typeof result.page === 'object' ? result.page : {};
      const currentTotal = numeric(pageInfo.total);
      if (currentTotal !== null) total = currentTotal;
      if (rows.length < pageSize || (total !== null && list.length >= total)) break;
      pageSize += PAGE_SIZE;
    }

    if (total !== null && list.length < total) {
      throw new Error('积分商品未全部拉取（' + list.length + '/' + total + '），本次不同步');
    }
    return list;
  }
}

function mapProduct(item) {
  const id = firstString(item.id, item.goodsId, item.productId);
  const discount = numeric(item.discountCoins);
  const normal = numeric(item.coins);
  const pointsCost = discount !== null && discount > 0 ? discount : normal;
  const stock = numeric(item.stockQty);
  // canBuy 是“当前用户是否有资格/积分是否足够”，不是全局下架状态，不能用于商品状态。
  const status = stock !== null && stock <= 0 ? 'sold_out' : 'on_sale';

  return {
    externalId: id,
    name: firstString(item.skuName, item.goodsName, item.name) || '积分商品',
    description: firstString(item.description, item.goodsDesc, item.subTitle),
    imageUrl: firstString(item.img, item.image, item.imageUrl) || null,
    pointsCost: pointsCost === null ? 0 : pointsCost,
    cashCost: null,
    stock,
    status,
    limitPerUser: numeric(item.limitBuyNum ?? item.limitNum),
    raw: item,
  };
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const catalog = new ChoubaoCatalog(adapter);

    const cached = await catalog.loadCache();
    if (cached) {
      try {
        const products = (await catalog.listAll())
          .map(mapProduct)
          .filter((item) => item.externalId && item.name && item.pointsCost > 0);
        const result = await ctx.products.sync(products, { deactivateMissing: true });
        return {
          ok: true,
          message: '同步积分商品 ' + products.length + ' 个',
          data: { total: products.length, ...result },
        };
      } catch (error) {
        if (!(error instanceof SessionExpiredError) && !isTokenMessage(error.message)) throw error;
        ctx.log.info('缓存 token 失效，重新登录');
        await catalog.clearCache();
      }
    }

    await catalog.login();
    try {
      const products = (await catalog.listAll())
        .map(mapProduct)
        .filter((item) => item.externalId && item.name && item.pointsCost > 0);
      const result = await ctx.products.sync(products, { deactivateMissing: true });
      return {
        ok: true,
        message: '同步积分商品 ' + products.length + ' 个',
        data: { total: products.length, ...result },
      };
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }
  },
  __test: { mapProduct, numeric },
};
