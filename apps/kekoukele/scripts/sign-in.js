'use strict';

/**
 * 可口可乐小程序每日签到。
 *
 * 迁移自青龙脚本 kekoukele.js：
 *   - GET /api/sp-portal/store/icoke/wechat/loginNoCache/{code} 换 jwtString
 *   - GET /api/icoke-customer/icoke/mini/customer/main/points 查快乐瓶
 *   - GET /api/icoke-sign/icoke/mini/sign/main/sign 签到
 *   - Authorization 直接放 JWT（没有 Bearer 前缀），请求头保持原脚本
 *
 * 解包补充：当前版本登录页改用 POST loginNoCache（body 带 code），
 * GET 版本作为主路径；若 GET 返回 404/405，再回退到 POST 同路径。
 * 解包里的 createMember / decodeWeChatPhone 在当前包中未被调用，
 * 登录响应含 silenceRegister，注册由登录接口自动完成；这里不自行提交手机号密文。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxa5811e0426a94686';
const API_BASE = 'https://member-api.icoke.cn';
const LOGIN_REFERER = 'https://servicewechat.com/wxa5811e0426a94686/496/page-frame.html';
const API_REFERER = 'https://servicewechat.com/wxa5811e0426a94686/421/page-frame.html';
const CACHE_TTL_SECONDS = 6 * 3600;
const LOGIN_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36 ' +
  'MicroMessenger/7.0.20.1781 NetType/WIFI MiniProgramEnv/Windows WindowsWechat/WMPF XWEB/50249';

/** 业务或网络错误。 */
class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

/** JWT 失效。 */
class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

/** 需要人工注册会员。 */
class RegisterRequiredError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RegisterRequiredError';
    this.details = details || {};
  }
}

/** 判断是否为登录态失效。 */
function isTokenError(error) {
  const status = Number(error && error.status);
  const code = String((error && error.code) || '');
  const message = String((error && error.message) || '');
  if (status === 401 || status === 403) return true;
  if (['0401', '0403', '401', '403'].includes(code)) return true;
  return /0401|0403|401|403|token|jwt|登录|授权|失效|过期|authorization|unauthorized/i.test(
    message,
  );
}

/** 是否为需要注册会员。 */
function isRegisterError(error) {
  const message = String((error && error.message) || '');
  return /未注册|请先注册|注册会员|非会员|不是会员|开通会员/.test(message);
}

/** 取数字，失败返回 null。 */
function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

class CokeTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
  }

  loginHeaders() {
    return {
      'User-Agent': LOGIN_USER_AGENT,
      Accept: 'application/json, text/plain, */*',
      xweb_xhr: '1',
      'Content-Type': 'application/json',
      'Sec-Fetch-Site': 'cross-site',
      'Sec-Fetch-Mode': 'cors',
      'Sec-Fetch-Dest': 'empty',
      Referer: LOGIN_REFERER,
      'Accept-Language': 'zh-CN,zh;q=0.9',
    };
  }

  apiHeaders() {
    return {
      accept: 'application/json, text/plain, */*',
      'accept-language': 'zh-CN,zh;q=0.9',
      authorization: this.token,
      'content-type': 'application/json',
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
      'sec-fetch-site': 'cross-site',
      xweb_xhr: '1',
      Referer: API_REFERER,
      'Referrer-Policy': 'unsafe-url',
    };
  }

  async call(method, path, options = {}) {
    let response;
    try {
      response = await this.a.request({
        method,
        url: API_BASE + path,
        headers: options.headers || {},
        body: method === 'GET' ? undefined : options.body,
        timeoutMs: 30000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    const result = response.data || {};
    if (response.status === 401 || response.status === 403) {
      throw new SessionExpiredError('HTTP ' + response.status);
    }
    if (response.status !== 200) {
      throw new ApiError(
        'HTTP ' + response.status + '：' + JSON.stringify(result).slice(0, 200),
        result.code,
        response.status,
      );
    }
    return result;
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

  async loginByCode(code) {
    const path =
      '/api/sp-portal/store/icoke/wechat/loginNoCache/' + encodeURIComponent(code);
    let response;
    try {
      response = await this.a.request({
        method: 'GET',
        url: API_BASE + path,
        headers: this.loginHeaders(),
        timeoutMs: 30000,
      });
    } catch (error) {
      throw new ApiError('登录请求失败：' + (error.message || error), error.code, error.status);
    }

    // 当前版本小程序改为 POST loginNoCache，GET 不可用时回退。
    if (response.status === 404 || response.status === 405) {
      response = await this.a.request({
        method: 'POST',
        url: API_BASE + '/api/sp-portal/store/icoke/wechat/loginNoCache',
        headers: this.loginHeaders(),
        body: { code },
        timeoutMs: 30000,
      });
    }

    const result = response.data || {};
    if (response.status !== 200) {
      throw new ApiError(
        '登录失败：HTTP ' + response.status + ' ' + JSON.stringify(result).slice(0, 200),
        result.code,
        response.status,
      );
    }
    const token = result.jwtString ? String(result.jwtString) : '';
    if (!token) {
      throw new ApiError(result.message || result.msg || '登录响应缺少 jwtString', result.code);
    }
    this.token = token;
    await this.saveCache();
    this.a.ctx.log.info('登录成功');
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    await this.loginByCode(code);
  }

  async queryPoints() {
    const result = await this.call(
      'GET',
      '/api/icoke-customer/icoke/mini/customer/main/points',
      { headers: this.apiHeaders() },
    );
    const balance = numeric(result.point);
    if (balance === null) {
      const error = new ApiError(result.message || '积分响应缺少 point 字段', result.code);
      if (isTokenError(error)) throw new SessionExpiredError(error.message);
      if (isRegisterError(error)) throw new RegisterRequiredError(error.message);
      throw error;
    }
    this.a.ctx.log.info('快乐瓶：' + balance);
    return balance;
  }

  async sign() {
    try {
      const result = await this.call(
        'GET',
        '/api/icoke-sign/icoke/mini/sign/main/sign',
        { headers: this.apiHeaders() },
      );
      if (result.success === true || String(result.success) === 'true') {
        const gained = numeric(result.point);
        return {
          ok: true,
          alreadyDone: false,
          message: '签到成功' + (gained === null ? '' : '，获得 ' + gained + ' 快乐瓶'),
          gained,
        };
      }
      const message = result.message || result.msg || JSON.stringify(result).slice(0, 200);
      if (/已签到|已签|重复|今日/.test(String(message))) {
        return { ok: true, alreadyDone: true, message: '今日已签到' };
      }
      const bodyError = new ApiError(message, result.code);
      if (isTokenError(bodyError)) throw new SessionExpiredError(message);
      if (isRegisterError(bodyError)) throw new RegisterRequiredError(message);
      return { ok: false, alreadyDone: false, message: '签到失败：' + message };
    } catch (error) {
      if (error instanceof SessionExpiredError || error instanceof RegisterRequiredError) {
        throw error;
      }
      if (/已签到|已签|重复|今日/.test(String(error.message || ''))) {
        return { ok: true, alreadyDone: true, message: '今日已签到' };
      }
      return { ok: false, alreadyDone: false, message: '签到失败：' + (error.message || error) };
    }
  }

  async execute() {
    const before = await this.queryPoints();
    const sign = await this.sign();
    const after = await this.queryPoints();
    return { ...sign, pointsBefore: before, balance: after };
  }

  async run() {
    const cached = await this.loadCache();
    if (cached) {
      try {
        await this.queryPoints();
        this.a.ctx.log.info('使用缓存 token');
      } catch (error) {
        this.a.ctx.log.info('缓存 token 不可用，重新登录');
        await this.clearCache();
      }
    }

    if (!this.token) await this.login();

    try {
      return await this.execute();
    } catch (error) {
      if (error instanceof RegisterRequiredError || isRegisterError(error)) throw error;
      if (!(error instanceof SessionExpiredError) && !isTokenError(error)) throw error;
      this.a.ctx.log.info('登录态失效，重新登录后重试一次');
      await this.clearCache();
      await this.login();
      return this.execute();
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new CokeTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError || isRegisterError(error)) {
        throw ctx.manualRequired('可口可乐需要先注册会员：' + (error.message || error), {
          details: { action: 'register', ...(error.details || {}) },
        });
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'JWT 已过期'));
      }
      throw error;
    }

    const balance = typeof result.balance === 'number' ? result.balance : null;
    if (balance !== null) {
      await ctx.points.sync({
        balance,
        estimated: false,
        rulesText: '可口可乐签到获得快乐瓶，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics:
        balance === null
          ? undefined
          : {
              pointsBefore: result.pointsBefore,
              pointsAfter: balance,
              earned: typeof result.gained === 'number' ? result.gained : undefined,
            },
      data: { balance },
    };
  },
  CokeTask,
  __test: { isTokenError, isRegisterError, numeric },
};
