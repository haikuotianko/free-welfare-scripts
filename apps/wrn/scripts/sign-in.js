'use strict';

/**
 * 薇诺娜专柜商城小程序每日签到。
 *
 * 迁移自青龙脚本 wrn.js，登录三步：
 *   1) ctx.yyb.getCode({ appId }) 取 wx.login code
 *   2) GET https://zhls.qq.com/wxlogin/getOpenId?appid=&js_code= 换明文 openId/unionId
 *   3) ctx.yyb.getPhoneAuth({ appId }) 取新式手机号 phoneCode
 *      POST https://api.qiumeiapp.com/zgxcx/10001/zgxcxUserFastLogin
 *      form code=<phoneCode>&unionid=<unionId>&xcxOpenid=<openId>&zgCounterId=0&vm1Code=&registerSource=0
 *      -> code==200，data.zgUserToken
 * 签到：POST https://api.qiumeiapp.com/zg-activity/zg-daily/zgSigninNew
 *      form appUserToken=<token>
 *      -> code==200 成功 / code==703 今日已签 / code==600 token 失效（自动重登一次）
 *
 * zgCounterId / vm1Code / registerSource 为应用级固定常量，非个人凭证。
 * 快速登录即注册，没有独立注册接口；拿不到 openId 或手机号授权时转人工注册。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx250394ab3f680bfa';
const GETOPENID_URL = 'https://zhls.qq.com/wxlogin/getOpenId';
const LOGIN_URL = 'https://api.qiumeiapp.com/zgxcx/10001/zgxcxUserFastLogin';
const BASE_URL = 'https://api.qiumeiapp.com/zg-activity/zg-daily/';
const EP_SIGN = 'zgSigninNew';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_6_1 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.56(0x18003830) NetType/WIFI Language/zh_CN';

/** 业务或网络错误。 */
class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

/** 用 wx.login code 换 openId/unionId 失败。 */
class OpenIdExchangeError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'OpenIdExchangeError';
    this.details = details || {};
  }
}

/** YYB 未返回手机号授权 code。 */
class PhoneAuthRequiredError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'PhoneAuthRequiredError';
    this.details = details || {};
  }
}

/** 快速登录/注册被服务端拒绝。 */
class LoginRejectedError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'LoginRejectedError';
    this.details = details || {};
  }
}

/** 安全转对象。 */
function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/** 取第一个非空字符串。 */
function firstString(...values) {
  for (const value of values) {
    if (value === undefined || value === null) continue;
    const text = String(value);
    if (text) return text;
  }
  return '';
}

/** 取数字，失败返回 null。 */
function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** 截断日志里的响应内容。 */
function short(value, max = 300) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (!text) return '';
  return text.length > max ? text.slice(0, max) + '...' : text;
}

/** 今日已签判断，保留原脚本正则。 */
function isAlreadyDone(value) {
  return /已签|已经签|签到过|重复|已完成|already/i.test(String(value || ''));
}

/** token 失效判断，保留原脚本正则。 */
function isTokenBad(value) {
  return /token|登录|未授权|失效|过期|未登录|鉴权|重新登陆|重新登录/i.test(
    String(value || ''),
  );
}

/** 解析 JSON 响应。 */
function jsonOf(response) {
  const value = response && response.data;
  if (value && typeof value === 'object') return value;
  const text = String(
    (response && response.text) || (typeof value === 'string' ? value : ''),
  ).trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch (error) {
    return { message: text.slice(0, 300) };
  }
}

/** 从 YYB 手机号授权结果里取 phoneCode。 */
function phoneCodeOf(auth) {
  if (!auth || typeof auth !== 'object') return { code: '', keys: [] };
  let nested = auth.data;
  if (typeof nested === 'string') {
    try {
      nested = JSON.parse(nested);
    } catch (error) {
      nested = null;
    }
  }
  const merged = { ...auth, ...asObject(nested) };
  const raw = asObject(merged.raw);
  const result = asObject(merged.result);
  return {
    code: firstString(
      merged.code,
      merged.authCode,
      merged.phoneCode,
      raw.code,
      result.code,
      result.authCode,
    ),
    keys: Object.keys(auth),
  };
}

class WrnTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.openId = '';
    this.unionId = '';
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (cached && cached.token) {
      this.token = String(cached.token);
      return true;
    }
    return false;
  }

  async saveCache() {
    if (!this.token) return;
    await this.a.cacheSet(
      'auth',
      {
        token: this.token,
        openId: this.openId,
        unionId: this.unionId,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    await this.a.cacheDelete('auth');
  }

  async getOpenIdUnionId(jsCode) {
    let response;
    try {
      response = await this.a.request({
        method: 'GET',
        url: GETOPENID_URL,
        query: { appid: MINI_APP_ID, js_code: jsCode },
        headers: {
          'User-Agent': USER_AGENT,
          Accept: '*/*',
          Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/637/page-frame.html',
        },
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new OpenIdExchangeError('getOpenId 请求失败：' + (error.message || error), {
        step: 'getOpenId',
      });
    }

    const data = jsonOf(response);
    const inner = asObject(data.data);
    const result = asObject(data.result);
    const openId = firstString(
      data.openId,
      data.openid,
      data.OpenId,
      inner.openId,
      inner.openid,
      result.openId,
    );
    const unionId = firstString(
      data.unionId,
      data.unionid,
      data.UnionId,
      inner.unionId,
      inner.unionid,
      result.unionId,
    );
    if (!openId || !unionId) {
      throw new OpenIdExchangeError(
        'getOpenId 换取失败(HTTP ' + response.status + '): ' + short(data),
        { step: 'getOpenId', status: response.status },
      );
    }
    this.openId = openId;
    this.unionId = unionId;
    return { openId, unionId };
  }

  async getPhoneCode() {
    let auth;
    try {
      auth = await this.a.ctx.yyb.getPhoneAuth({ appId: MINI_APP_ID });
    } catch (error) {
      throw new PhoneAuthRequiredError('取手机号失败：' + (error.message || error), {
        step: 'getPhoneAuth',
      });
    }

    const fields = phoneCodeOf(auth);
    if (!fields.code) {
      throw new PhoneAuthRequiredError(
        '取手机号未返回 phoneCode，请在小程序内完成手机号授权',
        { step: 'getPhoneAuth', resultKeys: fields.keys },
      );
    }
    return fields.code;
  }

  async login() {
    const jsCode = await this.a.getCode({ appId: MINI_APP_ID });
    const { openId, unionId } = await this.getOpenIdUnionId(jsCode);
    this.a.ctx.log.info('换取 openId/unionId 成功');

    const phoneCode = await this.getPhoneCode();
    this.a.ctx.log.info('取手机号 phoneCode 成功');

    const form =
      'code=' +
      encodeURIComponent(phoneCode) +
      '&unionid=' +
      encodeURIComponent(unionId) +
      '&xcxOpenid=' +
      encodeURIComponent(openId) +
      '&zgCounterId=0&vm1Code=&registerSource=0';

    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        url: LOGIN_URL,
        headers: {
          Host: 'api.qiumeiapp.com',
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': USER_AGENT,
          Accept: '*/*',
          Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/753/page-frame.html',
        },
        rawBody: form,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new LoginRejectedError('登录请求失败：' + (error.message || error), {
        step: 'fastLogin',
      });
    }

    const data = jsonOf(response);
    const inner = asObject(data.data);
    const token = firstString(
      inner.zgUserToken,
      inner.token,
      inner.appUserToken,
      data.zgUserToken,
    );
    if (Number(data.code) !== 200 || !token) {
      throw new LoginRejectedError(
        '登录失败(code=' +
          data.code +
          '): ' +
          ((data.msg || data.message) || short(data)),
        { step: 'fastLogin', status: response.status, code: data.code },
      );
    }

    this.token = token;
    await this.saveCache();
    this.a.ctx.log.info('登录成功');
  }

  async signRequest() {
    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        url: BASE_URL + EP_SIGN,
        headers: {
          Host: 'api.qiumeiapp.com',
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': USER_AGENT,
          Accept: '*/*',
          Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/637/page-frame.html',
        },
        rawBody: 'appUserToken=' + encodeURIComponent(this.token),
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('签到请求失败：' + (error.message || error), error.code, error.status);
    }
    return jsonOf(response);
  }

  async sign(retry = true) {
    const data = await this.signRequest();
    const code = Number(data.code);

    if (code === 200) {
      const result = asObject(data.data);
      const integral = numeric(result.integral);
      this.a.ctx.log.info(
        '签到成功' + (integral === null ? '' : '，积分 ' + integral),
      );
      return {
        ok: true,
        alreadyDone: false,
        message: '签到成功' + (integral === null ? '' : '，获得 ' + integral + ' 积分'),
        points: integral,
      };
    }

    if (code === 703) {
      this.a.ctx.log.info('今日已签到');
      return { ok: true, alreadyDone: true, message: '今日已签到', points: null };
    }

    const message = String(data.msg || data.message || short(data));
    if (isAlreadyDone(message)) {
      this.a.ctx.log.info('今日已签到（' + message + '）');
      return {
        ok: true,
        alreadyDone: true,
        message: '今日已签到（' + message + '）',
        points: null,
      };
    }

    if (retry && (code === 600 || isTokenBad(message))) {
      this.a.ctx.log.info('会话失效，重新登录后重试');
      await this.clearCache();
      await this.login();
      return this.sign(false);
    }

    return {
      ok: false,
      alreadyDone: false,
      message: '签到失败(code=' + data.code + '): ' + message,
      points: null,
    };
  }

  async run() {
    const usedCache = await this.loadCache();
    if (usedCache) this.a.ctx.log.info('使用缓存 token');
    if (!this.token) await this.login();
    return this.sign(true);
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new WrnTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof OpenIdExchangeError) {
        throw ctx.manualRequired(
          '薇诺娜登录无法用 code 换取明文 openId/unionId：' +
            error.message +
            '。请在小程序内手动登录后重试',
          { details: { action: 'register', step: 'getOpenId', ...error.details } },
        );
      }
      if (error instanceof PhoneAuthRequiredError) {
        throw ctx.manualRequired(
          '薇诺娜登录需要微信手机号授权：' + error.message,
          { details: { action: 'register', step: 'phoneAuth', ...error.details } },
        );
      }
      if (error instanceof LoginRejectedError) {
        throw ctx.manualRequired(
          '薇诺娜快速登录被服务端拒绝：' +
            error.message +
            '。请在小程序内手动完成登录/注册后重试',
          { details: { action: 'register', step: 'fastLogin', ...error.details } },
        );
      }
      throw error;
    }

    const points = typeof result.points === 'number' ? result.points : null;
    if (points !== null) {
      await ctx.points.sync({
        balance: points,
        estimated: false,
        rulesText: '薇诺娜专柜商城每日签到积分，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: points === null ? undefined : { pointsAfter: points },
      data: points === null ? undefined : { balance: points },
    };
  },
  WrnTask,
  __test: { isAlreadyDone, isTokenBad, numeric, phoneCodeOf },
};
