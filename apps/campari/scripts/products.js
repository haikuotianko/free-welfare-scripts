'use strict';

/**
 * 金巴厘杯中空间积分商品同步。
 *
 * 解包接口：POST /cgs-api/wxApi/pointCommodity/getPointCommodityList
 * 请求：{ consumeType: 0, pageIndex, pageSize }
 * 商品字段：id/name/listImg/point
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx059d0e2508ab7045';
const API_BASE = 'https://camparicrm.81680.cn';
const PAGE_VERSION = '70';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) MicroMessenger/3.9.12 MiniProgramEnv/Windows ' +
  'WindowsWechat/WMPF';

function headers(token) {
  return {
    'Content-Type': 'application/json',
    'User-Agent': USER_AGENT,
    Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
    ...(token ? { Authorization: 'Bearer ' + token } : {}),
  };
}

function mapProduct(item) {
  const total = Number(item.totalCount ?? item.stock ?? item.remainStock ?? item.remain);
  const stock = Number.isFinite(total) && total > 0 ? total : null;
  const shelf =
    item.shelfFlag !== false &&
    !item.downShelfTime &&
    String(item.delFlag || '0') !== '1';
  const soldOut = stock === 0;

  return {
    externalId: String(item.id ?? item.commodityId ?? ''),
    name: item.name || item.commodityName || '积分商品',
    description: item.detail || item.remark || item.desc || '',
    imageUrl: item.listImg || item.image || null,
    pointsCost: Number(item.point ?? item.points ?? 0),
    stock,
    status: shelf ? (soldOut ? 'sold_out' : 'on_sale') : 'off_shelf',
    limitPerUser: item.monthLimit ?? item.limitCount ?? item.limitNum ?? null,
    startAt: item.startTime || null,
    endAt: item.downShelfTime || item.endTime || null,
    raw: item,
  };
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    let token = '';
    let openid = '';

    const cached = await adapter.cacheGet('auth', {});
    if (cached && cached.token) {
      token = String(cached.token);
      openid = String(cached.openid || '');
      ctx.log.info('使用缓存 token');
    }

    async function request(apiPath, body, currentToken) {
      const response = await adapter.request({
        method: 'POST',
        baseURL: API_BASE,
        path: apiPath,
        headers: headers(currentToken),
        body: body || {},
        timeoutMs: 20000,
      });
      if (response.status !== 200) throw new Error(apiPath + ' HTTP ' + response.status);
      const data = response.data;
      if (!data || typeof data !== 'object') throw new Error(apiPath + ' 返回非 JSON');
      if (Number(data.code) !== 200) throw new Error(data.msg || '接口错误：' + (data.code || 'unknown'));
      return data;
    }

    async function login() {
      const code = await adapter.getCode({ appId: MINI_APP_ID });
      const result = await request(
        '/cgs-api/wxApi/getCodeToSession/' + encodeURIComponent(code),
        {},
        '',
      );
      const data = result.data && typeof result.data === 'object' ? result.data : {};
      token = String(data.token || '').trim();
      if (!token) throw new Error('登录未返回 token');
      openid = String(data.openid || '');
      await adapter.cacheSet('auth', { token, openid }, 7 * 86400);
      ctx.log.info('登录成功');
    }

    async function queryProducts() {
      try {
        const result = await request(
          '/cgs-api/wxApi/pointCommodity/getPointCommodityList',
          { consumeType: 0, pageIndex: 1, pageSize: 20 },
          token,
        );
        const list = Array.isArray(result.data) ? result.data : [];
        return list
          .map(mapProduct)
          .filter((product) => product.externalId && product.name && product.pointsCost > 0);
      } catch (error) {
        if (/token|授权|登录|401|403|过期|失效|认证失败/i.test(error.message)) {
          throw new Error('TOKEN_EXPIRED:' + error.message);
        }
        throw error;
      }
    }

    let products;
    try {
      if (!token) await login();
      products = await queryProducts();
    } catch (error) {
      if (!String(error.message || '').startsWith('TOKEN_EXPIRED:')) throw error;
      ctx.log.info('缓存 token 失效，重新登录');
      token = '';
      await adapter.cacheDelete('auth');
      await login();
      products = await queryProducts();
    }

    const result = await ctx.products.sync(products, { deactivateMissing: true });
    return {
      ok: true,
      message: '同步积分商品 ' + products.length + ' 个',
      data: { total: products.length, ...result },
    };
  },
  __test: { mapProduct },
};
