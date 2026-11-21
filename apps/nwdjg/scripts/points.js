'use strict';

/**
 * 浓五的酒馆积分查询。
 *
 * 解包接口：GET /scrm-promotion-service/mini/wly/user/info
 * 积分字段：data.member.points（与签到脚本使用的会员信息接口一致）
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxed3cf95a14b58a26';
const API_BASE = 'https://stdcrm.dtmiller.com';
const PAGE_VERSION = '270';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781 ' +
  'NetType/WIFI MiniProgramEnv/Windows WindowsWechat/WMPF XWEB/50249';

function headers(token) {
  return {
    'Content-Type': 'application/json',
    'User-Agent': USER_AGENT,
    xweb_xhr: '1',
    'sec-fetch-site': 'cross-site',
    'sec-fetch-mode': 'cors',
    'sec-fetch-dest': 'empty',
    referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
    'accept-language': 'zh-CN,zh;q=0.9',
    ...(token ? { authorization: 'Bearer ' + token } : {}),
  };
}

/** 缓存里是 JWT，服务端报错文案是英文的 “JWT expired”，提前看 exp 更稳。 */
function tokenExpired(token) {
  try {
    const part = String(token || '').split('.')[1];
    if (!part) return false;
    const payload = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return typeof payload.exp === 'number' && payload.exp * 1000 <= Date.now() + 60_000;
  } catch {
    return false;
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    let token = '';

    const cached = await adapter.cacheGet('auth', {});
    if (cached && cached.token) {
      token = String(cached.token);
      if (tokenExpired(token)) {
        ctx.log.info('缓存 token 已过期，重新登录');
        token = '';
        await adapter.cacheDelete('auth');
      } else {
        ctx.log.info('使用缓存 token');
      }
    }

    async function request(path, options) {
      const settings = options || {};
      return adapter.requestJson({
        method: settings.method || 'GET',
        baseURL: API_BASE,
        path,
        headers: headers(token),
        body: settings.body,
        timeoutMs: 20000,
      });
    }

    async function login() {
      const code = await adapter.getCode({ appId: MINI_APP_ID });
      const result = await request('/std-weixin-mp-service/miniApp/custom/login', {
        method: 'POST',
        body: { code, appId: MINI_APP_ID },
      });
      if (String(result.code) !== '0' || !result.data) {
        throw new Error('登录失败：' + (result.msg || '未返回 token'));
      }
      token = String(result.data);
      await adapter.cacheSet(
        'auth',
        { token, updatedAt: new Date().toISOString() },
        7 * 86400,
      );
      ctx.log.info('登录成功');
    }

    async function queryPoints() {
      const result = await request('/scrm-promotion-service/mini/wly/user/info');
      if (String(result.code) !== '0') {
        const message = String(result.msg || result.message || '');
        // 服务端 JWT 过期文案是英文的 “JWT expired”，只匹配中文会漏掉，导致不重新登录。
        if (
          ['401', '403'].includes(String(result.code)) ||
          /401|403|登录|token|jwt|expired|失效|过期|unauthorized|invalid/i.test(message)
        ) {
          throw new Error('TOKEN_EXPIRED:' + (message || result.code));
        }
        throw new Error('读取会员信息失败：' + (message || result.code));
      }
      const member = result.data && result.data.member ? result.data.member : {};
      const value = member.points ?? member.point ?? result.data?.points;
      const balance = Number(value);
      if (!Number.isFinite(balance)) {
        throw ctx.businessError('points_missing', '会员信息未返回积分字段');
      }
      return {
        balance,
        name: member.name || member.nickName || '',
        level: member.gradeName || member.levelName || '',
      };
    }

    try {
      if (!token) await login();
      var result = await queryPoints();
    } catch (error) {
      if (!String(error.message || '').startsWith('TOKEN_EXPIRED:')) throw error;
      ctx.log.info('缓存 token 失效，重新登录');
      token = '';
      await login();
      result = await queryPoints();
    }

    await ctx.points.sync({
      balance: result.balance,
      estimated: false,
      rulesText: '签到、消费和活动获得积分，具体以浓五的酒馆小程序页面为准',
    });

    return {
      ok: true,
      message: '当前积分 ' + result.balance,
      metrics: { pointsAfter: result.balance },
      data: { balance: result.balance, level: result.level },
    };
  },
};
