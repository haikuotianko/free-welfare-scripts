'use strict';

/**
 * 倍轻松 BREO 小程序每日签到（打卡）+ 浏览商城任务。
 *
 * 迁移自青龙脚本 bqs.js（并参考 BREO.py 的缓存 token 校验）：
 *   - GET  /app/minic/login/{code}               code 换 uid/openId/unionId
 *   - POST /breo-app/customer/loginByUid         uid 换业务 JWT token
 *   - POST /breo-app/getUserLevelInfoByUid       校验缓存 token（BREO.py）
 *   - POST /breo-app/user/po-task-info/punch     每日签到
 *   - POST /breo-app/user/po-task-info/mall      浏览商城（附带任务，best-effort）
 *
 * 成功判定：success === true 或 code 属于 {0000, 200, 200.0}。
 * 签到重复按今日已签到处理；token 失效自动重新登录并重试一次。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx61457400e4212cec';
const PAGE_VERSION = '390';
const LOGIN_BASE = 'https://breoplus.breo.cn/app/minic';
const APP_BASE = 'https://breoplus.breo.cn/breo-app';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) ' +
  'NetType/WIFI MiniProgramEnv/Windows WindowsWechat/WMPF';

/** 业务或网络错误。 */
class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

/** 登录态失效，需要重新取 code 登录。 */
class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

/** 账号未注册/未激活会员，且原脚本没有自动注册流程。 */
class RegisterRequiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RegisterRequiredError';
  }
}

/** 青龙脚本的成功判定。 */
function isSuccess(result) {
  if (!result || typeof result !== 'object') return false;
  return result.success === true || ['0000', '200', '200.0'].includes(String(result.code));
}

/** 青龙脚本的登录态失效判定。 */
function isTokenError(message) {
  return /40101|40102|token|登录|未登录|授权|过期|失效|未认证|请重新/i.test(String(message || ''));
}

/** 青龙脚本的重复签到判定。 */
function isAlreadySigned(message) {
  return /已签|签到过|重复|已经|今日已|已完成/.test(String(message || ''));
}

function short(value, limit = 220) {
  let text = '';
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch (error) {
    text = String(value || '');
  }
  if (!text) return '';
  text = text.replace(
    /"(token|accessToken|refreshToken|authorization|phone|mobile)"\s*:\s*"[^"]*"/gi,
    '"$1":"***"',
  );
  return text.length > limit ? text.slice(0, limit) + '...' : text;
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

class BreoTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.user = {};
  }

  appHeaders(token) {
    const headers = {
      'User-Agent': USER_AGENT,
      'Content-Type': 'application/json',
      deviceInfo: '{}',
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
    };
    if (token) headers.token = token;
    return headers;
  }

  taskHeaders(token) {
    return {
      token,
      'device-type': 'Xiaomi',
      'device-version': '10',
      channel: 'Breo',
      version_code: '30201',
      version: '3.2.1',
      encrypt: '1',
      'Content-Type': 'application/json; charset=UTF-8',
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
      'User-Agent': USER_AGENT,
    };
  }

  async request(options) {
    try {
      return await this.a.request({
        method: options.method || 'GET',
        url: options.url,
        headers: options.headers,
        body: options.body,
        rawBody: options.rawBody,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }
  }

  /** axios/平台都会解析 JSON；这里兼容文本响应。 */
  jsonOf(response) {
    if (response.data && typeof response.data === 'object') return response.data;
    const text = String(response.text || response.data || '').trim();
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch (error) {
      return {};
    }
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (cached && cached.token) {
      this.token = String(cached.token);
      this.user = asObject(cached.user);
      return true;
    }
    return false;
  }

  async saveCache() {
    await this.a.cacheSet(
      'auth',
      {
        token: this.token,
        user: this.user,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    this.user = {};
    await this.a.cacheDelete('auth');
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });

    // 第一步：code 换 uid / openId / unionId
    const first = await this.request({
      method: 'GET',
      url: LOGIN_BASE + '/login/' + encodeURIComponent(code),
      headers: this.appHeaders(),
    });
    const loginData = this.jsonOf(first);
    if (String(loginData.code) !== '200' || !loginData.data) {
      throw new ApiError('code 登录失败：' + short(loginData), loginData.code, first.status);
    }
    const userInfo = asObject(loginData.data);
    if (userInfo.registered === true) {
      throw new RegisterRequiredError('该微信账号尚未绑定手机号');
    }
    const uid = userInfo.uid;
    const openId = userInfo.openId;
    const unionId = userInfo.unionId;
    if (!uid) {
      throw new RegisterRequiredError('登录响应没有 uid，可能尚未完成注册');
    }

    // 第二步：uid 换业务 token
    const second = await this.request({
      method: 'POST',
      url: APP_BASE + '/customer/loginByUid',
      headers: this.appHeaders(),
      body: { uid, openId, unionId },
    });
    const tokenData = this.jsonOf(second);
    const result = asObject(tokenData.result);
    const token = String(result.token || '');
    if (!isSuccess(tokenData) || !token) {
      const message = String(tokenData.message || tokenData.msg || short(tokenData));
      if (/注册|未激活|绑定|会员/.test(message)) throw new RegisterRequiredError(message);
      throw new ApiError('业务 token 登录失败：' + message, tokenData.code, second.status);
    }

    this.token = token;
    this.user = { uid, nickname: userInfo.nickname || '' };
    await this.saveCache();
    this.a.ctx.log.info('登录成功' + (userInfo.nickname ? '：' + userInfo.nickname : ''));
  }

  /**
   * BREO.py 的缓存 token 校验：HTTP 200 且非登录态错误即视为有效。
   * 网络异常按无效处理，交给登录流程。
   */
  async validateToken() {
    try {
      const response = await this.request({
        method: 'POST',
        url: APP_BASE + '/getUserLevelInfoByUid',
        headers: this.appHeaders(this.token),
      });
      if (response.status !== 200) return false;
      const data = this.jsonOf(response);
      if (isSuccess(data)) return true;
      return !isTokenError(JSON.stringify(data));
    } catch (error) {
      return false;
    }
  }

  async punch() {
    const response = await this.request({
      method: 'POST',
      url: APP_BASE + '/user/po-task-info/punch',
      headers: this.taskHeaders(this.token),
      rawBody: '',
    });
    return { status: response.status, data: this.jsonOf(response) };
  }

  async sign(retry = true) {
    const result = await this.punch();
    const data = result.data;

    if (data.success === true) {
      const reward = asObject(data.result);
      const point = numeric(reward.point);
      const grow = numeric(reward.grow);
      let message = '签到成功';
      if (point !== null) message += '，获得 ' + point + ' 点';
      if (grow !== null) message += '，成长 +' + grow;
      return { ok: true, alreadyDone: false, message, earnedPoints: point, grow };
    }

    const message = String(data.message || data.msg || short(data));
    if (isAlreadySigned(message)) {
      return { ok: true, alreadyDone: true, message: '今日已签到（' + message + '）' };
    }

    if (isTokenError(message)) {
      if (retry) {
        this.a.ctx.log.info('签到会话失效，重新登录后重试');
        await this.clearCache();
        await this.login();
        return this.sign(false);
      }
      throw new SessionExpiredError(message);
    }

    return { ok: false, alreadyDone: false, message: '签到失败：' + message, details: short(data) };
  }

  /** 浏览商城是附带任务，失败不影响签到判定。 */
  async browseMall() {
    try {
      const response = await this.request({
        method: 'POST',
        url: APP_BASE + '/user/po-task-info/mall',
        headers: this.taskHeaders(this.token),
        rawBody: '',
      });
      const data = this.jsonOf(response);
      if (data.success === true) {
        const reward = asObject(data.result);
        const point = numeric(reward.point);
        const grow = numeric(reward.grow);
        let message = '浏览商城完成';
        if (point !== null) message += '，+ ' + point + ' 点';
        if (grow !== null) message += '，+ ' + grow + ' 成长';
        this.a.ctx.log.info(message);
        return { done: true, alreadyDone: false, point, grow };
      }
      const message = String(data.message || data.msg || '');
      if (/已|重复|完成/.test(message)) {
        this.a.ctx.log.info('商城任务今日已完成（' + message + '）');
        return { done: true, alreadyDone: true, message };
      }
      return { done: false, alreadyDone: false, message: message || short(data) };
    } catch (error) {
      this.a.ctx.log.warn('浏览商城任务失败，忽略：' + (error.message || error));
      return { done: false, alreadyDone: false, error: String(error.message || error) };
    }
  }

  async run() {
    const cached = await this.loadCache();
    if (cached) {
      this.a.ctx.log.info('使用缓存 token');
      if (!(await this.validateToken())) {
        this.a.ctx.log.info('缓存 token 已失效，重新登录');
        await this.clearCache();
      }
    }

    if (!this.token) await this.login();

    const sign = await this.sign();
    const mall = await this.browseMall();
    return { ...sign, mall, nickname: this.user.nickname || '' };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new BreoTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired(
          '倍轻松账号未注册或未激活会员：' +
            error.message +
            '。请点击「一键注册」完成手机号绑定后重试',
          { details: { action: 'register', step: 'login' } },
        );
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    const earned = numeric(result.earnedPoints);
    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: earned === null ? undefined : { earned },
      data: {
        earnedPoints: result.earnedPoints === undefined ? null : result.earnedPoints,
        grow: result.grow === undefined ? null : result.grow,
        nickname: result.nickname || undefined,
        mall: result.mall,
      },
      details: result.ok ? undefined : result.details,
    };
  },
  BreoTask,
  __test: { isSuccess, isTokenError, isAlreadySigned, numeric, short },
};
