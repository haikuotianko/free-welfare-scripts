'use strict';

/**
 * 雀巢会员俱乐部每日签到。
 *
 * 迁移自青龙脚本 nestle.js：
 *   - code 换 JWT access_token，缓存到 JWT 过期前 5 分钟
 *   - 签到前/后查询巢币和本月签到
 *   - 业务成功码 errcode=200
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxc5db704249c9bb31';
const API_BASE = 'https://crm.nestlechinese.com/openapi/';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) MicroMessenger/3.9.12 MiniProgramEnv/Windows ' +
  'WindowsWechat/WMPF';
const CACHE_TTL_SECONDS = 7 * 86400;

/**
 * 解析 JWT payload，仅用于读 exp，不校验签名。
 *
 * @param {string} token JWT
 * @returns {object} payload
 */
function decodeJwt(token) {
  try {
    const payload = String(token || '').split('.')[1];
    if (!payload) return {};
    const normalized = payload.replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(Buffer.from(normalized, 'base64').toString('utf8'));
  } catch (error) {
    return {};
  }
}

/**
 * 取第一个非空值。
 *
 * @param {...any} values 候选值
 * @returns {any} 第一个非空值
 */
function firstValue(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return '';
}

/**
 * 从积分响应里取余额。
 *
 * @param {object} result getuserbalance 响应
 * @returns {number|string} 巢币
 */
function pointsOf(result) {
  const data = result && result.data;
  if (typeof data === 'number') return data;
  if (typeof data === 'string' && data.trim() !== '' && Number.isFinite(Number(data))) {
    return Number(data);
  }
  const object = data && typeof data === 'object' ? data : {};
  return firstValue(
    object.balance,
    object.points,
    object.point,
    object.available_points,
    object.total_points,
    object.amount,
    '未知',
  );
}

/**
 * 解释签到结果。
 *
 * @param {object} result sign2025/sign 响应
 * @returns {{action: 'success'|'duplicate'|'failed', message: string}} 结果
 */
function interpretSignResult(result) {
  const payload = result && typeof result === 'object' ? result : {};
  const message = String(payload.errmsg || payload.msg || '').trim();

  if (Number(payload.errcode) === 200) {
    const data =
      payload.data && typeof payload.data === 'object' ? payload.data : {};
    const points = firstValue(data.sign_points, data.points, data.point, '未知');
    const days = firstValue(data.sign_day, '未知');
    return {
      action: 'success',
      message: '签到成功，获得巢币=' + points + '，连续=' + days,
    };
  }

  if (/已签|重复|already/i.test(message)) {
    return { action: 'duplicate', message: '今日已签到' };
  }

  return {
    action: 'failed',
    message:
      '签到失败（errcode=' +
      (payload.errcode === undefined ? '未知' : payload.errcode) +
      '）' +
      (message ? '：' + message : ''),
  };
}

/**
 * 统计本月已签天数和今天是否已签。
 *
 * @param {object} result getlist 响应
 * @returns {{days: number, signedToday: boolean, date: string}} 统计
 */
function signStats(result) {
  const data =
    result && result.data && typeof result.data === 'object' ? result.data : {};
  const list = Array.isArray(data.list) ? data.list : [];
  const date = String(data.time || '')
    .replace(/T/g, ' ')
    .slice(0, 10);
  return {
    days: list.length,
    signedToday: list.some(
      (item) => String(item.sign_time || '').slice(0, 10) === date,
    ),
    date,
  };
}

/** 转成数字，失败返回 null。 */
function numeric(value) {
  if (value === undefined || value === null || value === '' || value === '未知') {
    return null;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** token 失效错误。 */
class TokenExpiredError extends Error {}

class NestleTask {
  constructor(adapter) {
    this.a = adapter;
    this.authorization = '';
    this.jwt = {};
  }

  /**
   * 发请求并解析 JSON。
   *
   * @param {{method?: string, path: string, headers?: object, body?: string,
   *          query?: object}} options 请求参数
   * @returns {Promise<{status: number, data: object}>} 响应
   */
  async request(options) {
    const method = String(options.method || 'GET').toUpperCase();
    const response = await this.a.request({
      method,
      url: API_BASE + String(options.path || '').replace(/^\/+/, ''),
      headers: Object.assign(
        {
          'User-Agent': USER_AGENT,
          Accept: 'application/json, text/plain, */*',
        },
        options.headers || {},
      ),
      query: options.query,
      rawBody: options.body,
      timeoutMs: 20000,
    });
    let data = response.data;
    if (data === undefined) {
      if (response.text && response.text.trim()) {
        throw new Error('接口返回非 JSON（HTTP ' + response.status + '）');
      }
      data = {};
    }
    return { status: response.status, data: data || {} };
  }

  /**
   * 用 code 换 access_token。
   *
   * @returns {Promise<void>}
   */
  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const body = new URLSearchParams({
      client_id: 'wechatMini',
      client_secret: 'secret',
      grant_type: 'wechat_auth_code',
      auth_code: code,
    }).toString();

    const result = await this.request({
      method: 'POST',
      path: 'identityservice/connect/token',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });

    const accessToken = String((result.data || {}).access_token || '');
    if (result.status !== 200 || !accessToken) {
      throw new Error('登录失败 HTTP ' + result.status);
    }

    const tokenType = (result.data || {}).token_type || 'Bearer';
    this.authorization = tokenType + ' ' + accessToken;
    this.jwt = decodeJwt(accessToken);
    await this.saveToken();
    this.a.ctx.log.info('登录成功');
  }

  /**
   * 缓存 token，带上 JWT 的过期时间。
   *
   * @returns {Promise<void>}
   */
  async saveToken() {
    if (!this.authorization) return;
    const expiresAt = Number(this.jwt.exp || 0) * 1000;
    await this.a.cacheSet(
      'auth',
      {
        authorization: this.authorization,
        expiresAt: expiresAt || Date.now() + 50 * 60 * 1000,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  /**
   * 读缓存；快过期（不足 5 分钟）就当没有。
   *
   * @returns {Promise<string>} Authorization
   */
  async cachedToken() {
    const item = await this.a.cacheGet('auth', {});
    if (!item || !item.authorization || !item.expiresAt) return '';
    if (Date.now() > Number(item.expiresAt) - 5 * 60 * 1000) return '';
    return String(item.authorization);
  }

  /**
   * 调业务接口。
   *
   * @param {string} method GET/POST
   * @param {string} endpoint 路径
   * @param {object} [data] 请求体或查询参数
   * @param {boolean} [allowFail] 是否允许非 2xx
   * @returns {Promise<object>} 响应 JSON
   */
  async api(method, endpoint, data, allowFail) {
    const options = {
      method,
      path: endpoint,
      headers: {
        'Content-Type': 'application/json',
        Authorization: this.authorization,
        displayVersion: '0',
      },
    };
    if (method === 'GET') options.query = data || {};
    else options.body = JSON.stringify(data || {});

    const result = await this.request(options);
    if (result.status === 401 || result.status === 403) {
      throw new TokenExpiredError('HTTP ' + result.status);
    }
    if (!allowFail && (result.status < 200 || result.status >= 300)) {
      throw new Error(endpoint + ' HTTP ' + result.status);
    }
    return result.data;
  }

  /**
   * 查用户信息。
   *
   * @returns {Promise<void>}
   */
  async queryUser() {
    const result = await this.api('GET', 'member/api/User/GetUserInfo', {}, true);
    if (Number(result.errcode) !== 200) {
      this.a.ctx.log.warn('用户信息查询失败');
      return;
    }
    const user =
      result.data && typeof result.data === 'object' ? result.data : {};
    const name = firstValue(user.nickname, user.nickName, user.name, '未知');
    this.a.ctx.log.info(
      '用户：' + name + '，等级=' + firstValue(user.level_name, user.member_level_name, '未知'),
    );
  }

  /**
   * 查巢币。
   *
   * @param {string} [prefix] 日志前缀
   * @returns {Promise<number|string>} 巢币
   */
  async queryPoints(prefix) {
    const result = await this.api(
      'POST',
      'pointsservice/api/Points/getuserbalance',
      {},
      true,
    );
    if (Number(result.errcode) !== 200) {
      this.a.ctx.log.warn((prefix || '巢币') + '查询失败');
      return '未知';
    }
    const points = pointsOf(result);
    this.a.ctx.log.info((prefix || '巢币') + '：' + points);
    return points;
  }

  /**
   * 本月第一天，接口用它取本月签到列表。
   *
   * @returns {string} yyyy-MM-01
   */
  currentMonthFirstDay() {
    const now = new Date();
    return (
      now.getFullYear() +
      '-' +
      String(now.getMonth() + 1).padStart(2, '0') +
      '-01'
    );
  }

  /**
   * 查本月签到状态。
   *
   * @param {string} [prefix] 日志前缀
   * @returns {Promise<object>} 统计
   */
  async querySign(prefix) {
    const result = await this.api(
      'POST',
      'activityservice/api/sign2025/getlist',
      { rule_id: 1, time: this.currentMonthFirstDay(), goods_rule_id: 1 },
      true,
    );
    if (Number(result.errcode) !== 200) {
      this.a.ctx.log.warn((prefix || '签到信息') + '查询失败');
      return { days: 0, signedToday: false, date: '' };
    }
    const stats = signStats(result);
    this.a.ctx.log.info(
      '本月已签 ' + stats.days + ' 天，今日' + (stats.signedToday ? '已签' : '未签'),
    );
    return stats;
  }

  /**
   * 签到。
   *
   * @returns {Promise<{ok: boolean, alreadyDone: boolean, message: string}>} 结果
   */
  async sign() {
    const result = await this.api(
      'POST',
      'activityservice/api/sign2025/sign',
      { rule_id: 1, goods_rule_id: 1 },
      true,
    );
    const outcome = interpretSignResult(result);
    return {
      ok: outcome.action === 'success' || outcome.action === 'duplicate',
      alreadyDone: outcome.action === 'duplicate',
      message: outcome.message,
    };
  }

  /**
   * 执行：缓存 token 优先，登录后查询再签到。
   *
   * @returns {Promise<object>} 结果
   */
  async run() {
    try {
      return await this.execute();
    } catch (error) {
      if (!(error instanceof TokenExpiredError)) throw error;
      this.a.ctx.log.warn('token 失效，清除缓存后重新登录，重试一次');
      await this.a.cacheDelete('auth');
      this.authorization = '';
      return this.execute();
    }
  }

  /**
   * 单次执行。
   *
   * @returns {Promise<object>} 结果
   */
  async execute() {
    const cached = await this.cachedToken();
    if (cached) {
      this.authorization = cached;
      this.a.ctx.log.info('使用缓存 token');
    } else {
      await this.login();
    }

    await this.queryUser();
    const before = await this.queryPoints('签到前巢币');
    await this.querySign('签到前');

    const result = await this.sign();

    let points = numeric(before);
    if (result.ok) {
      const after = await this.queryPoints('签到后巢币').catch(() => null);
      await this.querySign('签到后').catch(() => null);
      points = numeric(after) ?? points;
    }
    return { ...result, points };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new NestleTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof TokenExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    if (typeof result.points === 'number') {
      await ctx.points.sync({
        balance: result.points,
        estimated: false,
        rulesText: '每日签到得巢币，具体以雀巢会员俱乐部小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics:
        typeof result.points === 'number' ? { pointsAfter: result.points } : undefined,
      data: typeof result.points === 'number' ? { balance: result.points } : undefined,
    };
  },
  NestleTask,
  TokenExpiredError,
  pointsOf,
  numeric,
  __test: { decodeJwt, pointsOf, interpretSignResult, signStats },
};
