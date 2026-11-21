'use strict';

/**
 * zippo 会员小程序每日签到。
 *
 * 迁移自青龙脚本 zippo.js：
 *   - POST /api/users/auth {code, scene:"1001", platform:"wxmp"} -> token(JWT)
 *   - GET  /api/users/profile -> memberLevel / nickname / phone(已脱敏)
 *   - POST /api/daily-signin -> rewards[]
 *   - 固定头 x-app-id / x-platform / x-platform-id / x-platform-env 保持不变
 *
 * 该后端没有业务成功码：成功是 HTTP 2xx 且响应体里没有 code；
 * 失败才带 code，且常放在 4xx JSON 体里（重复签到 HTTP 400 {"code":"already_signed"}）。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxaa75ffd8c2d75da7';
const BASE_URL = 'https://wx-center.zippo.com.cn';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Linux; Android 12; M2012K11AC Build/SKQ1.220303.001; wv) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/134.0.6998.136 ' +
  'Mobile Safari/537.36 MicroMessenger/8.0.48.2580(0x28003036) MiniProgramEnv/android';

const EP_LOGIN = '/api/users/auth';
const EP_SIGN = '/api/daily-signin';
const EP_USER = '/api/users/profile';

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

/** 该微信号还没注册 zippo 会员。 */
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
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

/** 该后端的成功判定：响应体没有 code。 */
function isOk(result) {
  return !result || !result.code;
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

/** 账号态：这个微信号还没在该平台注册/绑定。 */
function isNotRegistered(text) {
  return /未注册|未绑定|请先注册|请先绑定|not regist/i.test(String(text || ''));
}

function maskPhone(phone) {
  const value = String(phone || '');
  if (/^\d{11}$/.test(value)) return value.replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');
  return value;
}

class ZippoTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
  }

  async request(apiPath, body = null, withAuth = true, method = 'POST', query = null) {
    const isGet = String(method).toUpperCase() === 'GET';
    const payload = body || {};
    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
      Referer: `https://servicewechat.com/${MINI_APP_ID}/0/page-frame.html`,
      Accept: 'application/json, text/plain, */*',
      xweb_xhr: '1',
      'x-app-id': 'zippo',
      'x-platform': 'wxmp',
      'x-platform-id': MINI_APP_ID,
      'x-platform-env': 'release',
    };
    if (withAuth && this.token) headers.Authorization = `Bearer ${this.token}`;

    const params = query || (isGet && Object.keys(payload).length ? payload : undefined);

    let response;
    try {
      response = await this.a.request({
        method: isGet ? 'GET' : 'POST',
        url: BASE_URL + apiPath,
        headers,
        query: params,
        body: isGet ? undefined : payload,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    if (response.status < 200 || response.status >= 300) {
      // 业务结论常常躺在 4xx/5xx 的 JSON 体里，有对象就交给下游按业务码判断。
      if (response.data && typeof response.data === 'object') return response.data;
      throw new ApiError(
        `${apiPath} HTTP ${response.status}: ${short(response.data || response.text)}`,
        undefined,
        response.status,
      );
    }
    return response.data;
  }

  async loadCachedToken() {
    const cached = await this.a.cacheGet('auth', null);
    return cached && cached.token ? String(cached.token) : '';
  }

  async saveToken() {
    await this.a.cacheSet(
      'auth',
      { token: this.token, updatedAt: new Date().toISOString() },
      CACHE_TTL_SECONDS,
    );
  }

  async clearToken() {
    this.token = '';
    await this.a.cacheDelete('auth');
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const result = await this.request(
      EP_LOGIN,
      { code, scene: '1001', platform: 'wxmp' },
      false,
      'POST',
    );
    if (!isOk(result)) {
      const message = msgOf(result);
      if (isNotRegistered(message)) throw new RegisterRequiredError(message);
      throw new ApiError('登录失败：' + message, result && result.code, 200);
    }

    this.token = String((result && result.token) || '');
    if (!this.token) throw new ApiError('登录未返回 token：' + short(result));
    await this.saveToken();
    this.a.ctx.log.info('登录成功');
  }

  async queryUser(needLog = true) {
    const result = await this.request(EP_USER, {}, true, 'GET');
    if (!isOk(result)) {
      if (needLog) this.a.ctx.log.warn('读取资料失败：' + msgOf(result));
      return { ok: false, data: null, message: msgOf(result) };
    }
    // 有的接口没有 data/body 包装，响应体本身就是数据（zippo profile 就是）。
    const source = result || {};
    const data = source.data || source.datas || source.body || source;
    if (needLog) {
      const phone = maskPhone(data.phone);
      this.a.ctx.log.info(
        '会员：' + (data.memberLevel || '-') + (phone ? ` ${phone}` : ''),
      );
    }
    return { ok: true, data, message: '' };
  }

  async ensureLogin() {
    const cached = await this.loadCachedToken();
    if (!this.token && cached) {
      this.token = cached;
      const probe = await this.queryUser(false);
      if (probe.ok) {
        this.a.ctx.log.info('使用缓存 token');
        return;
      }
      this.a.ctx.log.info('缓存 token 失效，重新登录');
      await this.clearToken();
    }
    if (!this.token) await this.login();
  }

  async sign(retry = true) {
    const result = await this.request(EP_SIGN, {}, true, 'POST');
    if (isOk(result)) {
      return {
        ok: true,
        alreadyDone: false,
        message: '签到成功',
        rewards: Array.isArray(result && result.rewards) ? result.rewards : [],
      };
    }

    const message = msgOf(result);
    if (isAlreadyDone(message)) {
      return { ok: true, alreadyDone: true, message: `今日已签到（${message}）`, rewards: [] };
    }
    if (isNotRegistered(message)) throw new RegisterRequiredError(message);
    if (isAuthError(message)) {
      if (!retry) throw new SessionExpiredError(message);
      this.a.ctx.log.info('会话失效，重新登录后重试');
      await this.clearToken();
      await this.login();
      return this.sign(false);
    }
    return { ok: false, alreadyDone: false, message: '签到失败：' + message, rewards: [] };
  }

  async run() {
    await this.ensureLogin();
    const profile = await this.queryUser(true);
    const result = await this.sign();
    return { ...result, profile: profile.ok ? profile.data : null };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new ZippoTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired(error.message, {
          details: error.details || { action: 'register' },
        });
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    const profile = result.profile || {};
    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      data: {
        memberLevel: profile.memberLevel || null,
        nickname: profile.nickname || null,
        rewards: result.rewards || [],
      },
    };
  },
  ZippoTask,
  __test: { isOk, msgOf, isAlreadyDone, isAuthError, isNotRegistered, maskPhone },
};
