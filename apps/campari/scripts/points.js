'use strict';

/**
 * 金巴厘杯中空间积分查询。
 *
 * 解包接口：POST /cgs-api/wxApi/wechatUser/apiGetWechatUserInfo
 * 积分字段：data.point（见 hooks/user.js 与 components/sign-in/user.js）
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

    async function queryPoints() {
      try {
        const result = await request('/cgs-api/wxApi/wechatUser/apiGetWechatUserInfo', {}, token);
        const data = result.data && typeof result.data === 'object' ? result.data : {};
        const value = data.point ?? data.points ?? data.totalPoint ?? data.integral;
        const balance = Number(value);
        if (!Number.isFinite(balance)) {
          throw ctx.businessError('points_missing', '用户信息未返回点数字段');
        }
        return {
          balance,
          nickname: data.nickname || data.nickName || '',
          level: data.levelName || data.vipLevelName || '',
        };
      } catch (error) {
        if (/token|授权|登录|401|403|过期|失效|认证失败/i.test(error.message)) {
          throw new Error('TOKEN_EXPIRED:' + error.message);
        }
        throw error;
      }
    }

    let result;
    try {
      if (!token) await login();
      result = await queryPoints();
    } catch (error) {
      if (!String(error.message || '').startsWith('TOKEN_EXPIRED:')) throw error;
      ctx.log.info('缓存 token 失效，重新登录');
      token = '';
      await adapter.cacheDelete('auth');
      await login();
      result = await queryPoints();
    }

    await ctx.points.sync({
      balance: result.balance,
      estimated: false,
      rulesText: '签到和活动获得积分，具体以金巴厘杯中空间小程序页面为准',
    });

    return {
      ok: true,
      message: '当前积分 ' + result.balance,
      metrics: { pointsAfter: result.balance },
      data: { balance: result.balance, level: result.level },
    };
  },
};
