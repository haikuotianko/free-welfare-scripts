'use strict';

/**
 * 飞鹤会员每日签到。
 *
 * 迁移自青龙脚本 feihe.js，保留原接口与 fhSign 签名：
 *   - 取码：adapter.getCode()
 *   - 请求：adapter.requestJson()（ctx.http 白名单）
 *   - token 缓存：adapter.cacheGet/cacheSet('auth')（按账号隔离）
 *   - 单账号：只处理 ctx.account
 */

const crypto = require('crypto');
const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx4205ec55b793245e';
const API_BASE = 'https://www.feihevip.com';
const APP_ID = 'xmyx';
const APP_KEY = 'TwUQ01lKS1Km5zlV2f7amsZc5EQYkTbv';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) MicroMessenger/3.9.12 MiniProgramEnv/Windows ' +
  'WindowsWechat/WMPF';
const CACHE_TTL_SECONDS = 7 * 86400;

/**
 * 生成随机字符串，用作 fhNonceStr。
 *
 * @param {number} length 长度
 * @returns {string} 随机串
 */
function randomString(length) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let result = '';
  for (let index = 0; index < length; index += 1) {
    result += chars[Math.floor(Math.random() * chars.length)];
  }
  return result;
}

/**
 * 纯函数：拼签名原文。
 *
 * @param {object} headers 请求头（含 fhAppid/fhNonceStr/fhTimestamp/token）
 * @param {string} dataText POST body 的 JSON 字符串；GET 为空串
 * @returns {string} 待 md5 的文本
 */
function buildSignText(headers, dataText) {
  const keys = ['fhAppid', 'fhNonceStr', 'fhTimestamp', dataText].sort();
  const text = keys.reduce((result, key) => {
    if (Object.prototype.hasOwnProperty.call(headers, key)) {
      return result + key + headers[key];
    }
    return result + key;
  }, '');
  return text + APP_KEY;
}

/**
 * 构造带签名的请求头。
 *
 * @param {{data?: any, token?: string, nonce?: string, timestamp?: number}} [options]
 * @returns {object} 请求头
 */
function buildSignedHeaders(options) {
  const settings = options || {};
  const headers = {
    fhAppid: APP_ID,
    fhNonceStr: settings.nonce || randomString(16),
    fhTimestamp: String(settings.timestamp || Math.floor(Date.now() / 1000)),
    token: settings.token || '',
    source: '1',
    'Content-Type': 'application/json',
    OrderUpdate: '1',
    visit: '',
  };
  const data = settings.data;
  const dataText =
    data && typeof data === 'object'
      ? JSON.stringify(data)
      : data
        ? String(data)
        : '';
  headers.fhSign = crypto
    .createHash('md5')
    .update(buildSignText(headers, dataText))
    .digest('hex')
    .toUpperCase();
  headers.Referer =
    'https://servicewechat.com/' + MINI_APP_ID + '/420/page-frame.html';
  headers['User-Agent'] = USER_AGENT;
  headers.Accept = 'application/json, text/plain, */*';
  return headers;
}

/**
 * 纯函数：判断签到信息里今天是否已签到。
 *
 * @param {object} info getSignInfo 的 data
 * @returns {boolean} 是否已签到
 */
function isSignedToday(info) {
  const data = info && typeof info === 'object' ? info : {};
  if (Number(data.isSignedInToday) === 1) return true;
  const dates = Array.isArray(data.signDateList) ? data.signDateList : [];
  const now = new Date();
  const today =
    now.getFullYear() +
    '-' +
    String(now.getMonth() + 1).padStart(2, '0') +
    '-' +
    String(now.getDate()).padStart(2, '0');
  return dates.some((value) => String(value).slice(0, 10) === today);
}

/** token 失效错误。 */
class TokenExpiredError extends Error {}

/**
 * 单个账号的签到任务。
 */
class FeiheTask {
  /**
   * @param {object} adapter 迁移适配器
   */
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
  }

  get log() {
    return this.a.ctx.log;
  }

  /**
   * 发请求。GET 不带 body，POST 用 JSON body 参与签名。
   *
   * @param {{method?: string, path: string, query?: object, data?: object, token?: string}} options
   * @returns {Promise<object>} 响应 JSON
   */
  request(options) {
    const method = String(options.method || 'GET').toUpperCase();
    const isGet = method === 'GET';
    const headers = buildSignedHeaders({
      data: isGet ? null : options.data,
      token: options.token || '',
    });

    return this.a.requestJson({
      method,
      baseURL: API_BASE,
      path: options.path,
      query: options.query,
      headers,
      body: isGet ? undefined : options.data,
      timeoutMs: 15000,
    });
  }

  /**
   * 缓存 token。
   *
   * @returns {Promise<void>}
   */
  async saveToken() {
    if (!this.token) return;
    await this.a.cacheSet('auth', { token: this.token }, CACHE_TTL_SECONDS);
  }

  /**
   * 用 code 登录。
   *
   * @returns {Promise<void>}
   */
  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const result = await this.request({
      path: '/api/starMember/getUserToken',
      query: { code },
      token: '',
    });

    const data = result.data && typeof result.data === 'object' ? result.data : {};
    const token = String(result.token || data.token || '');
    if (!token) throw new Error('登录未返回 token');

    this.token = token;
    await this.saveToken();
    this.log.info('登录成功');
  }

  /**
   * 校验 token，并看首页签到模块。
   *
   * @returns {Promise<boolean>} 是否有效
   */
  async checkToken() {
    const result = await this.request({
      method: 'POST',
      path: '/api/structures/index',
      data: { id: '' },
      token: this.token,
    });
    if (String(result.code) !== '200') return false;
    const signModule = (result.data?.modules || []).find(
      (item) => String(item.moduleType) === '17',
    );
    this.log.info(
      '首页信息读取成功' + (signModule ? '，已发现签到入口' : '，未发现签到入口'),
    );
    return true;
  }

  /**
   * 签到并查询签到后的积分。
   * 新版本小程序使用：
   *   - POST /api/member/signin/sign
   *   - GET  /api/member/signin/getSignInfo?signType=1
   * 旧版 taskDetail/completeTask 对当前账号只会返回空任务。
   *
   * @returns {Promise<{ok: boolean, message: string, alreadyDone?: boolean, points?: number}>} 结果
   */
  async signIn() {
    const signed = await this.request({
      method: 'POST',
      path: '/api/member/signin/sign',
      data: {},
      token: this.token,
    });
    const alreadyDone = String(signed.code) === '102000001';
    if (String(signed.code) !== '200' && !alreadyDone) {
      if (/401|登录|token|失效|过期/i.test(signed.msg || '')) {
        throw new TokenExpiredError(signed.msg || 'token 失效');
      }
      return {
        ok: false,
        message:
          '签到失败：' +
          (signed.msg || JSON.stringify(signed).slice(0, 200)) +
          '（code=' +
          String(signed.code) +
          '）',
      };
    }

    const info = await this.request({
      path: '/api/member/signin/getSignInfo',
      query: { signType: 1 },
      token: this.token,
    });
    if (String(info.code) !== '200') {
      if (/401|登录|token|失效|过期/i.test(info.msg || '')) {
        throw new TokenExpiredError(info.msg || 'token 失效');
      }
      return {
        ok: false,
        message:
          '签到状态查询失败：' +
          (info.msg || JSON.stringify(info).slice(0, 200)),
      };
    }

    const data = info.data && typeof info.data === 'object' ? info.data : {};
    const points = Number(data.memberDetail && data.memberDetail.totalPoint);
    if (data.signErrorMsg) {
      return { ok: false, message: '签到失败：' + data.signErrorMsg, points };
    }
    if (alreadyDone || isSignedToday(data)) {
      return {
        ok: true,
        alreadyDone,
        message: alreadyDone ? '今日已签到' : '签到成功',
        points: Number.isFinite(points) ? points : undefined,
      };
    }
    return {
      ok: false,
      message: '签到接口已提交，但未查询到今日签到状态，请在小程序确认',
      points: Number.isFinite(points) ? points : undefined,
    };
  }

  /**
   * 缓存 token 优先；失效时重新登录并重试一次。
   *
   * @returns {Promise<object>} 结果
   */
  async run() {
    const cached = await this.a.cacheGet('auth', {});
    if (cached && cached.token) {
      this.token = String(cached.token);
      this.log.info('使用缓存 token');
      if (!(await this.checkToken())) {
        this.log.info('缓存 token 失效，重新登录');
        this.token = '';
      }
    }

    if (!this.token) await this.login();

    try {
      return await this.signIn();
    } catch (error) {
      if (!(error instanceof TokenExpiredError)) throw error;
      this.log.warn('token 失效，重新登录后重试一次');
      this.token = '';
      await this.login();
      try {
        return await this.signIn();
      } catch (retryError) {
        if (retryError instanceof TokenExpiredError) {
          throw this.a.ctx.authExpired(retryError.message);
        }
        throw retryError;
      }
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new FeiheTask(adapter);
    const result = await task.run();

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics:
        typeof result.points === 'number' ? { earned: result.points } : undefined,
      data:
        typeof result.points === 'number'
          ? { earned: result.points }
          : undefined,
    };
  },
  __test: { buildSignText, isSignedToday },
};
