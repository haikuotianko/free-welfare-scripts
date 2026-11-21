'use strict';

/**
 * 认养一头牛（牛奶卡商城）小程序签到。
 *
 * 迁移自青龙脚本 rytyn.js：
 *   - 登录前先取手机号授权数据（encryptedData / iv / phoneCode），再取 wx.login code
 *   - POST /mall/xhr/minilogin，body { encryptedData, offset: iv, wxCode, code: phoneCode }
 *   - token 优先取响应头 X-Auth-Token，其次 body.data.token
 *   - POST /mall/xhr/task/checkin/save 签到并返回积分/等级（幂等）
 *   - GET  /mall/xhr/task/checkin/getRule 规则查询（辅助，失败不影响签到）
 *
 * 该店没有独立注册接口：minilogin 即“手机号一键登录/注册”。
 * 若 YYB 拿不到手机号授权密文，抛 manualRequired，details.action = 'register'。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx0408f3f20d769a2f';
const BASE_URL = 'https://www.milkcard.mall.ryytngroup.com';
const PAGE_VERSION = '323';
const CACHE_TTL_SECONDS = 7 * 86400;
const EP_LOGIN = '/mall/xhr/minilogin';
const EP_CHECKIN = '/mall/xhr/task/checkin/save';
const EP_RULE = '/mall/xhr/task/checkin/getRule';
const USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.61(0x18003d24) NetType/4G Language/zh_CN';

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

/** YYB 未返回手机号授权数据，无法完成登录/注册。 */
class PhoneAuthRequiredError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'PhoneAuthRequiredError';
    this.details = details || {};
  }
}

/** 服务端拒绝手机号登录。 */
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

/** 手机号脱敏。 */
function maskPhone(phone) {
  const text = String(phone || '');
  return text.length >= 11 ? text.slice(0, 3) + '****' + text.slice(-4) : text;
}

/** 保留原脚本的登录态失效判断。 */
function isAuthError(value) {
  return /token|登录|未授权|失效|过期|未登录|鉴权|401|403/i.test(String(value || ''));
}

/** 解析 YYB 手机号授权结果，兼容 wx_server 的 data/raw 嵌套。 */
function readPhoneAuth(auth) {
  if (!auth || typeof auth !== 'object') {
    return { encryptedData: '', iv: '', phoneCode: '', keys: [] };
  }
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
    encryptedData: firstString(raw.encryptedData, merged.encryptedData, result.encryptedData),
    iv: firstString(raw.iv, merged.iv, result.iv),
    phoneCode: firstString(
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

/** 读取响应头（大小写不敏感）。 */
function headerValue(headers, name) {
  if (!headers) return '';
  const target = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== target) continue;
    const value = headers[key];
    if (Array.isArray(value)) return String(value[0] || '');
    return value === undefined || value === null ? '' : String(value);
  }
  return '';
}

class RytynTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.phone = '';
    this.grade = null;
  }

  headers(extra = {}) {
    return {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
      ...extra,
    };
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
      { token: this.token, updatedAt: new Date().toISOString() },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    await this.a.cacheDelete('auth');
  }

  /** 取手机号授权加密数据；这是该店唯一的登录/注册入口。 */
  async getPhoneAuth() {
    let auth;
    try {
      auth = await this.a.ctx.yyb.getPhoneAuth({ appId: MINI_APP_ID });
    } catch (error) {
      throw new PhoneAuthRequiredError(
        '获取手机号授权失败：' + (error.message || error),
        { step: 'getPhoneAuth' },
      );
    }

    const fields = readPhoneAuth(auth);
    if (!fields.encryptedData || !fields.iv) {
      throw new PhoneAuthRequiredError(
        'YYB 未返回手机号授权加密数据（encryptedData/iv），请在小程序内完成手机号快捷登录',
        { step: 'getPhoneAuth', resultKeys: fields.keys },
      );
    }
    return fields;
  }

  async login() {
    const { encryptedData, iv, phoneCode } = await this.getPhoneAuth();
    // 手机号授权在前、取 code 在后，保证 session_key 一致（与青龙脚本一致）。
    const wxCode = await this.a.getCode({ appId: MINI_APP_ID });
    const body = { encryptedData, offset: iv, wxCode, code: phoneCode };

    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        url: BASE_URL + EP_LOGIN,
        headers: this.headers({
          Referer:
            'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
        }),
        body,
        timeoutMs: 30000,
      });
    } catch (error) {
      throw new LoginRejectedError('登录请求失败：' + (error.message || error), {
        step: 'minilogin',
        status: error.status,
        code: error.code,
      });
    }

    const data = jsonOf(response);
    let token = headerValue(response.headers, 'X-Auth-Token');
    if (!token) {
      const inner = asObject(data.data);
      token = firstString(
        inner.token,
        inner['x-auth-token'],
        inner.xAuthToken,
        data.token,
      );
    }
    if (!token) {
      throw new LoginRejectedError(
        '登录未返回 token: HTTP ' +
          response.status +
          ' code=' +
          (data && data.code) +
          ' msg=' +
          ((data && (data.msg || data.message)) || short(data)),
        {
          step: 'minilogin',
          status: response.status,
          code: data && data.code,
        },
      );
    }

    this.token = String(token);
    await this.saveCache();
    this.a.ctx.log.info('登录成功');
  }

  async callApi(method, pathname, payload) {
    let response;
    try {
      response = await this.a.request({
        method,
        url: BASE_URL + pathname,
        headers: this.headers({
          'X-Auth-Token': this.token,
          Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/305/page-frame.html',
        }),
        body: String(method).toUpperCase() === 'GET' ? undefined : payload || {},
        timeoutMs: 30000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }
    return { status: response.status, data: jsonOf(response) };
  }

  async sign(retry = true) {
    // checkin/save 同时完成签到和状态查询，接口幂等。
    const { status, data } = await this.callApi('POST', EP_CHECKIN, {});
    const code = data && data.code;
    const message = String((data && (data.msg || data.message)) || '');

    if (String(code) === '200') {
      const result = asObject(data.data);
      const point = numeric(result.point);
      this.phone = String(result.phone || '');
      this.grade = result.grade === undefined ? null : result.grade;
      const parts = [];
      if (point !== null) parts.push('积分 ' + point);
      if (this.phone) parts.push('手机 ' + maskPhone(this.phone));
      if (this.grade !== null) parts.push('等级 ' + this.grade);
      this.a.ctx.log.info('签到成功' + (parts.length ? '（' + parts.join('，') + '）' : ''));

      // 辅助拉一次规则，失败不影响签到。
      try {
        await this.callApi('GET', EP_RULE);
      } catch (error) {
        this.a.ctx.log.warn('签到规则查询失败：' + (error.message || error));
      }

      return {
        ok: true,
        alreadyDone: false,
        message: '签到成功' + (point === null ? '' : '，获得 ' + point + ' 积分'),
        points: point,
        grade: this.grade,
        phone: this.phone,
      };
    }

    if (/已签|签到过|重复|已完成|今日已/.test(message)) {
      const result = asObject(data.data);
      const point = numeric(result.point);
      this.phone = String(result.phone || this.phone);
      this.grade = result.grade === undefined ? this.grade : result.grade;
      this.a.ctx.log.info('今日已签到（' + message + '）');
      return {
        ok: true,
        alreadyDone: true,
        message: '今日已签到（' + message + '）',
        points: point,
        grade: this.grade,
        phone: this.phone,
      };
    }

    if (
      retry &&
      (isAuthError(code) || isAuthError(message) || status === 401 || status === 403)
    ) {
      this.a.ctx.log.info('会话失效，重新登录后重试');
      await this.clearCache();
      await this.login();
      return this.sign(false);
    }

    return {
      ok: false,
      alreadyDone: false,
      message:
        '签到失败: HTTP ' +
        status +
        ' code=' +
        code +
        ' msg=' +
        (message || short(data)),
      points: null,
      grade: this.grade,
      phone: this.phone,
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
    const task = new RytynTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof PhoneAuthRequiredError) {
        throw ctx.manualRequired(
          '认养一头牛登录需要微信手机号授权：' + error.message,
          { details: { action: 'register', step: 'phoneAuth', ...error.details } },
        );
      }
      if (error instanceof LoginRejectedError) {
        throw ctx.manualRequired(
          '认养一头牛手机号登录被服务端拒绝：' +
            error.message +
            '。请在小程序内手动完成手机号快捷登录后重试',
          { details: { action: 'register', step: 'minilogin', ...error.details } },
        );
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    const points = typeof result.points === 'number' ? result.points : null;
    if (points !== null) {
      await ctx.points.sync({
        balance: points,
        estimated: false,
        rulesText: '认养一头牛每日签到积分，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: points === null ? undefined : { pointsAfter: points },
      data: {
        balance: points,
        grade: result.grade === undefined ? undefined : result.grade,
        phone: result.phone ? maskPhone(result.phone) : undefined,
      },
    };
  },
  RytynTask,
  __test: { isAuthError, numeric, maskPhone, readPhoneAuth, headerValue },
};
