'use strict';

/**
 * 天牛旧衣服回收每日签到。
 *
 * 迁移自青龙脚本 tnjy.js，保留游客 token 与表单协议：
 *   - POST /api/login/getWxMiniProgramSessionKey 用 code 换 token
 *   - POST /api/Person/index 校验 token
 *   - POST /api/Person/sign 签到，data 是本次获得的环保币
 * 所有请求都是表单，token 放在 body 里。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx887c2f947bffa76e';
const API_BASE = 'https://tianniunew.fzjingzhou.com';
const PAGE_VERSION = '6';
const GUEST_TOKEN = 'wek2020123456788wek';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) MicroMessenger/3.9.12 MiniProgramEnv/Windows ' +
  'WindowsWechat/WMPF';

/** 判断错误是否和登录态有关。 */
function isTokenError(message) {
  return /token|登录|验证失败|9999|401|403|expire|过期|失效/i.test(
    String(message || ''),
  );
}

/** 纯函数：解释签到结果。 */
function interpretSignResult(result) {
  if (result && result.ok) {
    const beans = result.beans;
    return {
      action: 'success',
      message:
        '签到成功' +
        (beans !== undefined && beans !== null ? '，获得 ' + beans + ' 环保币' : ''),
    };
  }

  const message = String((result && result.message) || '未知错误');
  if (/已签到|今日已|重复|已经签到/.test(message)) {
    return { action: 'duplicate', message: '今日已签到' };
  }
  if (isTokenError(message)) {
    return { action: 'token', message };
  }
  return { action: 'failed', message };
}

/** 纯函数：环保币数量可能是数字或数字字符串。 */
function numericBeans(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim())) {
    return Number(value.trim());
  }
  return null;
}

/** token 失效错误。 */
class TokenExpiredError extends Error {}

class TnjyTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
  }

  headers() {
    return {
      'Content-Type': 'application/x-www-form-urlencoded',
      platform: 'MP-WEIXIN',
      'User-Agent': USER_AGENT,
      Referer:
        'https://servicewechat.com/' +
        MINI_APP_ID +
        '/' +
        PAGE_VERSION +
        '/page-frame.html',
    };
  }

  /** 发形式表单请求。 */
  async postForm(apiPath, data, token) {
    const body = new URLSearchParams(
      Object.assign({}, data, { token: token || GUEST_TOKEN }),
    ).toString();

    const response = await this.a.request({
      method: 'POST',
      baseURL: API_BASE,
      path: apiPath,
      headers: this.headers(),
      rawBody: body,
      responseType: 'json',
      timeoutMs: 20000,
    });

    if (response.status !== 200) {
      throw new Error(apiPath + ' HTTP ' + response.status);
    }

    const result = response.data;
    if (!result || typeof result !== 'object') {
      throw new Error(apiPath + ' 返回非 JSON');
    }
    if (Number(result.code) !== 1000) {
      const failed = new Error(
        result.msg || '接口错误：' + (result.code || 'unknown'),
      );
      failed.data = result;
      throw failed;
    }
    return result;
  }

  /** 用 YYB code 登录。 */
  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const result = await this.postForm(
      '/api/login/getWxMiniProgramSessionKey',
      { code, gdtVid: '' },
      GUEST_TOKEN,
    );
    const data = result.data && typeof result.data === 'object' ? result.data : {};
    const token = String(data.token || result.token || '').trim();
    if (!token) throw new Error('登录未返回 token');

    this.token = token;
    await this.a.cacheSet(
      'auth',
      {
        token,
        userInfo: data.personInfo || {},
        updatedAt: new Date().toISOString(),
      },
      7 * 86400,
    );
    this.a.ctx.log.info('登录成功');
  }

  /** 校验 token；失效返回 false。 */
  async checkToken() {
    try {
      await this.postForm('/api/Person/index', {}, this.token);
      return true;
    } catch (error) {
      return false;
    }
  }

  /** 签到。 */
  async sign() {
    try {
      const result = await this.postForm('/api/Person/sign', {}, this.token);
      const outcome = interpretSignResult({ ok: true, beans: result.data });
      return {
        ok: true,
        message: outcome.message,
        beans: numericBeans(result.data),
      };
    } catch (error) {
      const outcome = interpretSignResult({ ok: false, message: error.message });
      if (outcome.action === 'token') {
        throw new TokenExpiredError(outcome.message);
      }
      return {
        ok: outcome.action === 'duplicate',
        alreadyDone: outcome.action === 'duplicate',
        message: outcome.message,
      };
    }
  }

  /** 缓存 token 优先；失效时重新登录并只重试一次。 */
  async run() {
    const cache = await this.a.cacheGet('auth', {});
    if (cache && cache.token) {
      this.token = String(cache.token);
      this.a.ctx.log.info('使用缓存 token');
      if (!(await this.checkToken())) {
        this.a.ctx.log.warn('缓存 token 失效，重新登录');
        this.token = '';
      }
    }

    if (!this.token) await this.login();

    try {
      return await this.sign();
    } catch (error) {
      if (!(error instanceof TokenExpiredError)) throw error;
      this.a.ctx.log.warn('token 失效，重新登录后重试一次');
      this.token = '';
      await this.login();
      return this.sign();
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new TnjyTask(adapter);
    const result = await task.run();

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics:
        typeof result.beans === 'number' ? { earned: result.beans } : undefined,
      data:
        typeof result.beans === 'number'
          ? { earned: result.beans }
          : undefined,
    };
  },
  TnjyTask,
  TokenExpiredError,
  __test: { interpretSignResult, numericBeans },
};
