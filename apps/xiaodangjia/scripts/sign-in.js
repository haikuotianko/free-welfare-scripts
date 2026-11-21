'use strict';

/**
 * 小铛家（xiaodangjia）每日签到。
 *
 * 迁移自青龙脚本 xiaodangjia.js，并按 25 版小程序更新：
 *   - POST /app/login/wechatLogin {code, encryptedData, iv} -> data.token
 *   - POST /app/score/sign {tmplIds, platform} -> 成功码 code=0/200 或 success=true
 *   - 之后所有请求带 Authorization: <token> 和 Appid: xiaodangjia；token 缓存 7 天
 *   - 原脚本没有会员资料/积分接口，因此不查询积分
 *   - 4xx/5xx 的 JSON 体仍按业务码判断（"今日已签到"可能返回 400/500）
 *   - 未注册账号抛 ctx.manualRequired(..., { details: { action: 'register' } })
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx7f5bc6f204abc629';
const BASE = 'https://lm.api.sujh.net';
const EP_LOGIN = '/app/login/wechatLogin';
const EP_SIGN = '/app/score/sign';
const CACHE_TTL_SECONDS = 7 * 86400;
const ACCEPTED_STATUS = [200, 201, 202, 204, 400, 401, 403, 404, 405, 409, 412, 422, 429, 500, 502, 503, 504];
const USER_AGENT =
  'Mozilla/5.0 (Linux; Android 12; M2012K11AC Build/SKQ1.220303.001; wv) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Version/4.0 Chrome/134.0.6998.136 Mobile Safari/537.36 ' +
  'MicroMessenger/8.0.48.2580(0x28003036) MiniProgramEnv/android';

/** 业务或网络错误。 */
class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

/** 该微信号还没有在小铛家注册会员。 */
class RegisterRequiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RegisterRequiredError';
  }
}

function short(value, max = 200) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? text.slice(0, max) + '...' : text;
}

/** 该后端的成功判定，与原脚本一致。 */
function isOk(res) {
  return (
    Number(res && res.code) === 0 ||
    Number(res && res.code) === 200 ||
    (res && res.success === true)
  );
}

function msgOf(res) {
  const message = res && (res.msg || res.message);
  return String(message || short(res));
}

/** 每天跑一次，「已签到」必须当成成功而不是失败。 */
function isAlreadyDone(text) {
  return /已签|已经签|签到过|重复|已完成|already/i.test(String(text || ''));
}

function isAuthError(text) {
  return /登录|token|未授权|未登录|失效|过期|重新|401/i.test(String(text || ''));
}

/** 账号态：这个微信号还没在该平台注册/绑定，不是脚本缺陷。 */
function isNotRegistered(text) {
  return /未注册|未绑定|请先注册|请先绑定|not regist/i.test(String(text || ''));
}

class XiaodangjiaTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
  }

  headers(withAuth = true) {
    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/25/page-frame.html',
      Accept: 'application/json, text/plain, */*',
      xweb_xhr: '1',
      Appid: 'xiaodangjia',
    };
    if (withAuth && this.token) headers.Authorization = this.token;
    return headers;
  }

  async request(apiPath, body = {}, withAuth = true) {
    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        url: BASE + apiPath,
        headers: this.headers(withAuth),
        body: body || {},
        timeoutMs: 20000,
        acceptedStatus: ACCEPTED_STATUS,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    // 业务结论常常躺在 4xx/5xx 的 JSON 体里（"今日已签到"见过 400 也见过 500）。
    const data = response.data;
    if (response.status < 200 || response.status >= 300) {
      if (data && typeof data === 'object') return data;
      throw new ApiError(
        apiPath + ' HTTP ' + response.status + '：' + short(data || response.text),
        undefined,
        response.status,
      );
    }
    return data || {};
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    let auth = null;
    try {
      auth = await this.a.ctx.yyb.getPhoneAuth({ appId: MINI_APP_ID });
    } catch (error) {
      throw new RegisterRequiredError(
        '获取手机号授权失败：' + (error && error.message ? error.message : String(error)),
      );
    }
    const encryptedData = auth && String(auth.encryptedData || '');
    const iv = auth && String(auth.iv || '');
    if (!encryptedData || !iv) {
      throw new RegisterRequiredError('登录需要手机号授权 encryptedData/iv，YYB 未返回');
    }

    const res = await this.request(EP_LOGIN, { code, encryptedData, iv }, false);
    if (!isOk(res)) {
      throw new ApiError('登录失败：' + msgOf(res), res && res.code);
    }

    const data = res.data && typeof res.data === 'object' ? res.data : {};
    this.token = String(data.token || '');
    if (!this.token) {
      throw new ApiError('登录未返回 token：' + short(res));
    }

    await this.a.cacheSet(
      'auth',
      { token: this.token, updatedAt: new Date().toISOString() },
      CACHE_TTL_SECONDS,
    );
    this.a.ctx.log.info('登录成功');
  }

  async ensureLogin() {
    if (!this.token) {
      const cached = await this.a.cacheGet('auth', null);
      if (cached && cached.token) {
        this.token = String(cached.token);
        // 原脚本没有会员资料接口（EP_USER=null），缓存 token 直接使用，失效时由签到请求触发重登。
        this.a.ctx.log.info('使用缓存 token');
      }
    }
    if (!this.token) await this.login();
  }

  async sign(retry = true) {
    const res = await this.request(EP_SIGN, { tmplIds: [], platform: 1 }, true);
    if (isOk(res)) {
      return { ok: true, alreadyDone: false, message: '签到成功', data: res };
    }

    const message = msgOf(res);
    if (isAlreadyDone(message)) {
      return {
        ok: true,
        alreadyDone: true,
        message: '今日已签到（' + message + '）',
        data: res,
      };
    }

    if (isNotRegistered(message)) {
      throw new RegisterRequiredError(message);
    }

    if (retry && isAuthError(message)) {
      this.a.ctx.log.info('会话失效，重新登录后重试');
      this.token = '';
      await this.a.cacheDelete('auth');
      await this.login();
      return this.sign(false);
    }

    return { ok: false, message: '签到失败：' + message, data: res };
  }

  async run() {
    await this.ensureLogin();
    return this.sign();
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new XiaodangjiaTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired(
          '该微信号还没在小铛家注册会员，请先在小程序内注册一次：' + (error.message || ''),
          { details: { action: 'register' } },
        );
      }
      throw error;
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      data: result.data,
    };
  },
  XiaodangjiaTask,
  __test: { isOk, isAlreadyDone, isAuthError, isNotRegistered, msgOf },
};
