'use strict';

/**
 * 上美广场（新版小程序）每日签到。
 *
 * 新 AppID：wxd63e2335d44317ea
 * API：https://mini.isanme.cn/
 *
 * 登录：POST index.php/mini/User/getToken { code, token? } -> { code: 200, token }
 * 签到状态：POST index.php/mini/Activity/userSignDays { year, month, token }
 *   -> { status: 200, data: { each_day, sign_today } }
 * 执行签到：POST index.php/mini/Activity/SignToday { token }
 *   -> { status: 200, data: { days } }
 *
 * 旧版 5 个 MallID（成都/晋江/扬州/厦门/重庆）已不再使用。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxd63e2335d44317ea';
const BASE_URL = 'https://mini.isanme.cn/';
const PAGE_VERSION = '68';
const CACHE_KEY = 'auth';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) MicroMessenger/7.0.20.1781 MiniProgramEnv/Windows WindowsWechat/WMPF';

const EP_LOGIN = 'index.php/mini/User/getToken';
const EP_SIGN_DAYS = 'index.php/mini/Activity/userSignDays';
const EP_SIGN = 'index.php/mini/Activity/SignToday';

class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

class RegisterRequiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RegisterRequiredError';
  }
}

function short(value, max = 240) {
  let text = '';
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch (error) {
    text = String(value || '');
  }
  text = text.replace(/("(?:token|session_key|openid|open_id|mobile|phone)"\s*:\s*")[^"]*"/gi, '$1***"');
  return text.length > max ? text.slice(0, max) + '...' : text;
}

function isAuthMessage(message) {
  return /token|登录|未登录|未授权|失效|过期|重新登录|session/i.test(
    String(message || ''),
  );
}

function isRegisterMessage(message) {
  return /未注册|请先注册|绑定手机|手机号|会员|授权/.test(String(message || ''));
}

class SanmeTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.fromCache = false;
  }

  headers() {
    return {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json, text/plain, */*',
      'User-Agent': USER_AGENT,
      Referer: `https://servicewechat.com/${MINI_APP_ID}/${PAGE_VERSION}/page-frame.html`,
    };
  }

  async post(apiPath, data) {
    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        url: BASE_URL + apiPath,
        headers: this.headers(),
        rawBody: new URLSearchParams(
          Object.entries(data || {}).map(([key, value]) => [key, String(value ?? '')]),
        ).toString(),
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }
    const result = response.data || {};
    if (response.status !== 200) {
      throw new ApiError(
        apiPath + ' HTTP ' + response.status + '：' + short(result),
        undefined,
        response.status,
      );
    }
    return result;
  }

  async loadCache() {
    const cached = await this.a.cacheGet(CACHE_KEY, null);
    if (!cached || !cached.token) return false;
    this.token = String(cached.token);
    return true;
  }

  async saveCache() {
    if (!this.token) return;
    await this.a.cacheSet(
      CACHE_KEY,
      { token: this.token, updatedAt: new Date().toISOString() },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    await this.a.cacheDelete(CACHE_KEY);
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const result = await this.post(EP_LOGIN, { code, token: this.token || '' });
    if (Number(result.code) !== 200 || !result.token) {
      const message = String(result.msg || result.message || short(result));
      if (isRegisterMessage(message)) throw new RegisterRequiredError(message);
      throw new ApiError('登录失败：' + (message || '未返回 token'), result.code);
    }
    this.token = String(result.token);
    await this.saveCache();
    this.a.ctx.log.info('登录成功');
  }

  async ensureLogin() {
    if (await this.loadCache()) {
      this.fromCache = true;
      this.a.ctx.log.info('使用缓存 token');
      return;
    }
    await this.login();
  }

  async signDays() {
    const now = new Date();
    const result = await this.post(EP_SIGN_DAYS, {
      year: now.getFullYear(),
      month: now.getMonth() + 1,
      token: this.token,
    });
    if (Number(result.status) !== 200) {
      const message = String(result.msg || result.message || short(result));
      if (isAuthMessage(message)) throw new SessionExpiredError(message);
      throw new ApiError('查询签到状态失败：' + (message || short(result)), result.status);
    }
    return result.data || {};
  }

  async doSign() {
    const result = await this.post(EP_SIGN, { token: this.token });
    const status = Number(result.status);
    const message = String(result.msg || result.message || '');
    if (status === 200) {
      return {
        ok: true,
        alreadyDone: false,
        message: '签到成功' + (result.data && result.data.days ? '，本月第 ' + result.data.days + ' 天' : ''),
        data: result.data || {},
      };
    }
    if (isAuthMessage(message)) throw new SessionExpiredError(message);
    if (isRegisterMessage(message)) throw new RegisterRequiredError(message);
    if (/已签|签到过|重复|今天.*签/.test(message)) {
      return { ok: true, alreadyDone: true, message: '今日已签到' };
    }
    throw new ApiError('签到失败：' + (message || short(result)), result.status);
  }

  async run() {
    await this.ensureLogin();
    let days;
    try {
      days = await this.signDays();
    } catch (error) {
      if (error instanceof SessionExpiredError && this.fromCache) {
        this.a.ctx.log.info('缓存 token 失效，重新登录后重试');
        await this.clearCache();
        await this.login();
        this.fromCache = false;
        days = await this.signDays();
      } else {
        throw error;
      }
    }

    const signed =
      Number(days.sign_today) === 1 ||
      days.sign_today === true ||
      days.sign_today === '1';
    if (signed) {
      return {
        ok: true,
        alreadyDone: true,
        message: '今日已签到，本月已签 ' + (Array.isArray(days.each_day) ? days.each_day.length : 0) + ' 天',
      };
    }

    let result;
    try {
      result = await this.doSign();
    } catch (error) {
      if (error instanceof SessionExpiredError && this.fromCache) {
        this.a.ctx.log.info('签到时登录态失效，重新登录后重试');
        await this.clearCache();
        await this.login();
        this.fromCache = false;
        result = await this.doSign();
      } else {
        throw error;
      }
    }
    return result;
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new SanmeTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired(
          '上美广场账号未完成注册/手机号绑定：' + error.message,
          { details: { action: 'register' } },
        );
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('上美广场登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      data: result.data || {},
    };
  },
  SanmeTask,
  __test: { short, isAuthMessage, isRegisterMessage },
};
