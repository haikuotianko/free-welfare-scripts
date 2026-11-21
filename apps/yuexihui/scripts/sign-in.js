'use strict';

/**
 * 中粮悦喜会小程序每日签到。
 *
 * 迁移自青龙脚本 yuexihui.js：
 *   - POST /auth/login {code, koOpenId:null} -> success===true，data.token
 *   - POST /member/base {} -> 会员资料（token 放在请求头 token）
 *   - POST /mission/sign/in {} -> 每日签到
 *   - 成功判定是 success===true（不是 code），失败原因在 message/msg
 *   - 业务结论可能放在 4xx/5xx 的 JSON 体里（例如「今日已签到」），不能在 HTTP 层丢掉
 *
 * 该后端没有注册接口；签到提示未注册/未绑定时转人工注册。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx4a9b92a0680e7b29';
const BASE_URL = 'https://yxh.cofco.com';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Linux; Android 12; M2012K11AC Build/SKQ1.220303.001; wv) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/134.0.6998.136 ' +
  'Mobile Safari/537.36 MicroMessenger/8.0.48.2580(0x28003036) MiniProgramEnv/android';

const EP_LOGIN = '/auth/login';
const EP_SIGN = '/mission/sign/in';
const EP_USER = '/member/base';

/** 业务或网络错误。 */
class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

/** 登录态失效。 */
class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

/** 该微信号还没在中粮悦喜会注册/绑定。 */
class RegisterRequiredError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RegisterRequiredError';
    this.details = details || { action: 'register' };
  }
}

function short(value, max = 200) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return !text ? '' : text.length > max ? `${text.slice(0, max)}...` : text;
}

/** 该后端的成功判定。 */
function isOk(result) {
  return Boolean(result) && result.success === true;
}

function msgOf(result) {
  return (result && (result.message || result.msg)) || short(result);
}

/** 每天跑一次，「已签到」必须当成成功而不是失败。 */
function isAlreadyDone(text) {
  return /已签|已经签|签到过|重复|已完成|already/i.test(String(text || ''));
}

function isAuthError(text) {
  return /登录|token|未授权|未登录|失效|过期|重新|401/i.test(String(text || ''));
}

/** 这个微信号还没在该平台注册/绑定，不是脚本缺陷。 */
function isNotRegistered(text) {
  return /未注册|未绑定|请先注册|请先绑定|not regist/i.test(String(text || ''));
}

class YuexihuiTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.user = {};
  }

  headers(withAuth) {
    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
      Referer: `https://servicewechat.com/${MINI_APP_ID}/0/page-frame.html`,
      Accept: 'application/json, text/plain, */*',
      xweb_xhr: '1',
    };
    if (withAuth && this.token) headers.token = this.token;
    return headers;
  }

  async request(path, options = {}) {
    const method = String(options.method || 'POST').toUpperCase();
    const withAuth = options.withAuth !== false;
    const body = options.body || {};

    let response;
    try {
      response = await this.a.request({
        method,
        baseURL: BASE_URL,
        path,
        headers: this.headers(withAuth),
        body: method === 'GET' ? undefined : body,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    if (response.status < 200 || response.status >= 300) {
      // 今日已签到见过 400 也见过 500，有 JSON 体就交给业务层按业务码判断。
      if (response.data && typeof response.data === 'object') return response.data;
      throw new ApiError(
        path + ' HTTP ' + response.status + '：' + short(response.text || response.data),
        undefined,
        response.status,
      );
    }
    return response.data;
  }

  async saveCache() {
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
    const res = await this.request(EP_LOGIN, {
      withAuth: false,
      body: { code, koOpenId: null },
    });
    if (!isOk(res)) {
      const message = msgOf(res);
      if (isNotRegistered(message)) throw new RegisterRequiredError(message);
      throw new ApiError('登录失败：' + message, res && res.code);
    }

    this.token = String((res.data && res.data.token) || '');
    if (!this.token) throw new ApiError('登录未返回 token：' + short(res));
    await this.saveCache();
    this.a.ctx.log.info('登录成功');
  }

  async queryUser(needLog = true) {
    if (!EP_USER) return true;
    const res = await this.request(EP_USER, { body: {} });
    if (!isOk(res)) {
      if (needLog) this.a.ctx.log.warn('读取资料失败：' + msgOf(res));
      return false;
    }

    // 有的接口没有 data/body 包装，响应体本身就是数据。
    const data =
      res.data ||
      res.datas ||
      res.body ||
      (res && typeof res === 'object' ? res : {});
    this.user = data && typeof data === 'object' ? data : {};

    if (needLog) {
      const bits = [];
      for (const key of [
        'nickname',
        'nickName',
        'name',
        'memberId',
        'integral',
        'points',
        'point',
        'score',
        'credits',
        'balance',
        'coin',
        'amount',
      ]) {
        if (this.user[key] !== undefined && this.user[key] !== null && this.user[key] !== '') {
          bits.push(`${key}=${this.user[key]}`);
        }
      }
      this.a.ctx.log.info('会员：' + (bits.join(' ') || short(this.user, 120)));
    }
    return true;
  }

  async ensureLogin() {
    const cached = await this.a.cacheGet('auth', null);
    if (cached && cached.token) {
      this.token = String(cached.token);
      if (await this.queryUser(false)) {
        this.a.ctx.log.info('使用缓存 token');
        return;
      }
      this.a.ctx.log.info('缓存 token 失效，重新登录');
      await this.clearCache();
    }
    if (!this.token) await this.login();
  }

  async sign(retry = true) {
    const res = await this.request(EP_SIGN, { body: {} });
    if (isOk(res)) return { ok: true, alreadyDone: false, message: '签到成功' };

    const message = msgOf(res);
    if (isAlreadyDone(message)) {
      return { ok: true, alreadyDone: true, message: `今日已签到（${message}）` };
    }
    if (isNotRegistered(message)) throw new RegisterRequiredError(message);
    if (isAuthError(message)) {
      if (!retry) throw new SessionExpiredError(message);
      this.a.ctx.log.info('会话失效，重新登录后重试');
      await this.clearCache();
      await this.login();
      return this.sign(false);
    }
    return { ok: false, alreadyDone: false, message: '签到失败：' + message };
  }

  async run() {
    await this.ensureLogin();
    await this.queryUser();
    return this.sign();
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new YuexihuiTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired(
          '该微信号还没有在中粮悦喜会注册/绑定：' +
            error.message +
            '，请先在中粮悦喜会小程序完成注册',
          { details: error.details || { action: 'register' } },
        );
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    const nickname =
      task.user.nickname || task.user.nickName || task.user.name || null;
    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      data: {
        nickname,
        memberId: task.user.memberId === undefined ? null : task.user.memberId,
      },
    };
  },
  YuexihuiTask,
  __test: { short, isOk, msgOf, isAlreadyDone, isAuthError, isNotRegistered },
};
