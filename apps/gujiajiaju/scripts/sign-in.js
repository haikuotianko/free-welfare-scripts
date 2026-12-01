'use strict';

/**
 * 顾家家居会员小程序签到。
 *
 * 迁移自青龙脚本 gujiajiaju.js：
 *   - POST /api/user/identify?code= 换取 tmpToken（status=4 表示可直接登录）
 *   - POST /api/user/authorizeLogin 换取 accessToken/memberId
 *   - POST /api/user/authorize/register 用微信手机号授权数据注册（encryptedData/iv）
 *   - GET  /integral-server/user/sign/calendar 查询签到日历
 *   - POST /integral-server/scenePoint/scene/point 签到
 *   - GET  /wx-mgr-api/userIntegral/getUserPoint 查询积分余额
 *
 * 业务成功码 code=0；401 视为登录失效；402/515 等按接口原样返回。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx0770280d160f09fe';
const PAGE_VERSION = '286';
const CLUB_BASE = 'https://mc.kukahome.com/club-server';
const INTEGRAL_BASE = 'https://mc.kukahome.com/integral-server';
const MGR_BASE = 'https://mc.kukahome.com/wx-mgr-api';
const BRAND_CODE = 'K001';
const SMALL_APPLICATION_ID = '667516';
const SMALL_CRYPTO = 'FH3yRrHG2RfexND8';
const VERSION_NUMBER = '2.8.6';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) MicroMessenger/3.9.12 MiniProgramEnv/Windows WindowsWechat/WMPF';
const STATUS_LOGGED_IN = 4;

/** 接口返回业务错误。 */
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

/** 账号未注册，需要手机号授权（或人工注册）。 */
class RegisterRequiredError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RegisterRequiredError';
    this.details = details;
  }
}

function isObject(value) {
  return Object.prototype.toString.call(value) === '[object Object]';
}

/** 青龙脚本的 buildParameterBase：按字符编码排序，跳过 null/空串/数组。 */
function buildParameterBase(data) {
  if (!data) return null;
  if (Array.isArray(data) || typeof data === 'string') return null;
  if (!isObject(data)) return null;
  const keys = Object.keys(data).sort((a, b) => {
    const ac = [...a].map((ch) => ch.charCodeAt(0));
    const bc = [...b].map((ch) => ch.charCodeAt(0));
    for (let i = 0; i < Math.min(ac.length, bc.length); i += 1) {
      if (ac[i] !== bc[i]) return ac[i] - bc[i];
    }
    return ac.length - bc.length;
  });
  const pairs = [];
  for (const key of keys) {
    const value = data[key];
    if (value === null || value === undefined || value === '') continue;
    if (Array.isArray(value)) continue;
    if (typeof value === 'object' && value !== null) {
      pairs.push(key + '=' + JSON.stringify(value));
      continue;
    }
    pairs.push(key + '=' + value);
  }
  return pairs.length ? pairs.join('&') : null;
}

/** parameterSign = md5(md5(base) + timestamp[4..10])。 */
function buildParameterSign(data, timestamp, md5) {
  const base = buildParameterBase(data);
  if (!base) return '';
  const salt = String(timestamp).substring(4, 10);
  return md5(md5(base) + salt);
}

/** 取数字，失败返回 null。 */
function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** 从用户信息或积分接口返回值里取积分余额。 */
function pointsOf(value) {
  if (value === undefined || value === null) return null;
  const direct = numeric(value);
  if (direct !== null) return direct;
  if (!isObject(value)) return null;
  for (const key of ['point', 'points', 'integral', 'totalPoint', 'pointBalance', 'availablePoint']) {
    const parsed = numeric(value[key]);
    if (parsed !== null) return parsed;
  }
  return null;
}

/** 判断错误是否表示登录态失效。 */
function isSessionError(error) {
  if (!error) return false;
  if (error instanceof SessionExpiredError) return true;
  const code = Number(error.code);
  if (code === 401) return true;
  const message = String(error.message || '');
  return /(登录|登陆|token).*(失效|过期|无效|未登录)|未登录|请重新登录|授权.*(失效|过期)/i.test(
    message,
  );
}

class GujiaTask {
  constructor(adapter) {
    this.a = adapter;
    this.tmpToken = '';
    this.accessToken = '';
    this.memberId = '';
    this.userInfo = {};
  }

  headers(method, params, data, timestamp, options) {
    const sign = this.a.ctx.crypto.md5(
      SMALL_APPLICATION_ID + SMALL_CRYPTO + timestamp,
    ).toLowerCase();
    const signedPayload = String(method).toUpperCase() === 'GET' ? params : data;
    const parameterSign = buildParameterSign(signedPayload, timestamp, (input) =>
      this.a.ctx.crypto.md5(input),
    );
    const headers = {
      'User-Agent': USER_AGENT,
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
      Accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/json',
      'X-Customer': this.memberId || '',
      brandCode: BRAND_CODE,
      appid: SMALL_APPLICATION_ID,
      sign,
      timestamp: String(timestamp),
      versionNumber: VERSION_NUMBER,
    };
    if (parameterSign) headers.parameterSign = parameterSign;
    if (!options || options.withAuth !== false) {
      if (this.accessToken) headers.AccessToken = this.accessToken;
    }
    if (!options || options.withTmpToken !== false) {
      if (this.tmpToken) headers.tmpToken = this.tmpToken;
    }
    return headers;
  }

  async request(options) {
    const method = String(options.method || 'POST').toUpperCase();
    const params = options.query || {};
    const data = options.body === undefined ? {} : options.body;
    const timestamp = Date.now();
    const headers = this.headers(method, params, data, timestamp, options);

    let response;
    try {
      response = await this.a.request({
        method,
        url: (options.baseURL || CLUB_BASE) + options.path,
        headers,
        query: params,
        body: method === 'GET' ? undefined : data,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    if (response.status !== 200) {
      throw new ApiError(
        'HTTP ' + response.status + '：' + JSON.stringify(response.data || {}).slice(0, 200),
        response.data && response.data.code,
        response.status,
      );
    }

    const result = response.data || {};
    const code = Number(result.code);
    if (code === 401) {
      throw new SessionExpiredError(result.message || result.msg || '登录状态已失效');
    }
    if (result.code !== undefined && ![0, 402, 515].includes(code)) {
      throw new ApiError(
        result.message || result.msg || JSON.stringify(result).slice(0, 200),
        result.code,
        response.status,
      );
    }
    return result;
  }

  applyToken(data) {
    const source = data || {};
    if (source.token || source.accessToken) {
      this.accessToken = String(source.token || source.accessToken);
    }
    if (source.memberId !== undefined && source.memberId !== null && source.memberId !== '') {
      this.memberId = String(source.memberId);
    }
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (!cached || !cached.accessToken) return false;
    this.accessToken = String(cached.accessToken);
    this.memberId = String(cached.memberId || '');
    return true;
  }

  async saveCache() {
    if (!this.accessToken) return;
    await this.a.cacheSet(
      'auth',
      {
        accessToken: this.accessToken,
        memberId: this.memberId,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.tmpToken = '';
    this.accessToken = '';
    this.memberId = '';
    this.userInfo = {};
    await this.a.cacheDelete('auth');
  }

  async identify() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const result = await this.request({
      method: 'POST',
      path: '/api/user/identify',
      query: { code },
      withAuth: false,
      withTmpToken: false,
    });
    if (Number(result.code) !== 0 || !result.data) {
      throw new ApiError(
        'identify 失败：' + (result.message || result.msg || '未返回用户状态'),
        result.code,
      );
    }
    return result.data;
  }

  async authorizeLogin() {
    const result = await this.request({
      method: 'POST',
      path: '/api/user/authorizeLogin',
      body: { source: '顾家小程序', contentName: '' },
      withAuth: false,
    });
    if (Number(result.code) !== 0 || !result.data || !result.data.token) {
      throw new ApiError(
        'authorizeLogin 失败：' + (result.message || result.msg || '未返回 token'),
        result.code,
      );
    }
    this.applyToken(result.data);
    this.tmpToken = '';
  }

  async register() {
    let phoneAuth;
    try {
      phoneAuth = await this.a.ctx.yyb.getPhoneAuth({ appId: MINI_APP_ID });
    } catch (error) {
      throw new RegisterRequiredError(
        '获取手机号授权失败：' + (error && error.message ? error.message : String(error)),
        { action: 'register', step: 'getPhoneAuth' },
      );
    }
    const encryptedData = phoneAuth && String(phoneAuth.encryptedData || '');
    const iv = phoneAuth && String(phoneAuth.iv || '');
    if (!encryptedData || !iv) {
      throw new RegisterRequiredError('该微信号还未注册顾家会员，YYB 未返回手机号授权数据', {
        action: 'register',
        step: 'getPhoneAuth',
        resultKeys: phoneAuth && typeof phoneAuth === 'object' ? Object.keys(phoneAuth) : [],
      });
    }

    const result = await this.request({
      method: 'POST',
      path: '/api/user/authorize/register',
      body: {
        encryptedData,
        iv,
        source: '顾家小程序',
        contentName: '',
        // 小程序注册接口会附带风控数据；平台侧没有设备指纹，传空值尝试兼容。
        shuMeiDeviceId: '',
        bangShengDeviceId: '',
        blackBox: '',
        os: 'weapp',
        appVersion: '1.0.0',
      },
      withAuth: false,
    });
    if (Number(result.code) !== 0 || !result.data || !result.data.token) {
      throw new RegisterRequiredError(
        '自动注册失败：' + (result.message || result.msg || '注册接口未返回 token'),
        { action: 'register', step: 'register', code: result.code },
      );
    }
    this.applyToken(result.data);
    this.tmpToken = '';
    this.a.ctx.log.info('手机号授权注册成功');
  }

  async login() {
    const info = await this.identify();
    this.tmpToken = String(info.token || '');
    if (!this.tmpToken) {
      throw new RegisterRequiredError('identify 未返回 tmpToken，无法继续登录', {
        action: 'register',
        step: 'identify',
        status: info.status,
      });
    }

    const status = Number(info.status);
    if (status === STATUS_LOGGED_IN) {
      await this.authorizeLogin();
      this.a.ctx.log.info('登录成功');
      return;
    }

    // 非 4 的状态先按已注册账号尝试授权登录；失败再走手机号注册。
    try {
      await this.authorizeLogin();
      this.a.ctx.log.info('登录成功（identify status=' + status + '）');
      return;
    } catch (error) {
      if (isSessionError(error)) throw error;
      this.a.ctx.log.info('授权登录未通过（status=' + status + '），尝试手机号注册');
    }

    await this.register();
    this.a.ctx.log.info('登录成功（手机号注册）');
  }

  async getUserInfo() {
    const result = await this.request({
      method: 'POST',
      path: '/api/user/info',
      body: {},
    });
    if (!result.data || typeof result.data !== 'object') {
      throw new SessionExpiredError('user/info 返回为空，登录态可能已失效');
    }
    this.userInfo = result.data;
    this.applyToken(result.data);
    return this.userInfo;
  }

  async queryPoints() {
    try {
      const result = await this.request({
        method: 'GET',
        baseURL: MGR_BASE,
        path: '/userIntegral/getUserPoint',
      });
      if (Number(result.code) === 0) return pointsOf(result.data);
    } catch (error) {
      if (isSessionError(error)) throw error;
      this.a.ctx.log.warn('积分接口读取失败：' + (error.message || error));
    }
    return null;
  }

  async getCalendar() {
    const result = await this.request({
      method: 'GET',
      baseURL: INTEGRAL_BASE,
      path: '/user/sign/calendar',
    });
    return result.data && typeof result.data === 'object' ? result.data : {};
  }

  async sign(calendar) {
    if (calendar && calendar.isTodaySigned) {
      return { ok: true, alreadyDone: true, message: '今日已签到', signCount: numeric(calendar.signCount) };
    }

    const result = await this.request({
      method: 'POST',
      baseURL: INTEGRAL_BASE,
      path: '/scenePoint/scene/point',
      body: { scene: 'sign', brandCode: BRAND_CODE },
    });

    const code = Number(result.code);
    if (code === 0) {
      const gain = pointsOf(result.data);
      if (gain !== null && gain > 0) {
        return {
          ok: true,
          alreadyDone: false,
          message: '签到成功，获得 ' + gain + ' 积分',
          gain,
        };
      }
      const after = await this.getCalendar();
      if (after.isTodaySigned) {
        return {
          ok: true,
          alreadyDone: true,
          message: '今日已签到',
          signCount: numeric(after.signCount),
        };
      }
      return {
        ok: false,
        alreadyDone: false,
        message: '签到接口返回 0 积分，可能活动未开始或受风控限制',
      };
    }

    const message = result.message || result.msg || '签到失败（code=' + code + '）';
    if (/已签|重复|already|今日/.test(String(message))) {
      return { ok: true, alreadyDone: true, message: '今日已签到' };
    }
    return { ok: false, alreadyDone: false, message };
  }

  async doTask() {
    let before = pointsOf(this.userInfo);
    if (before === null) before = await this.queryPoints();

    const calendar = await this.getCalendar();
    const result = await this.sign(calendar);

    try {
      const latest = await this.getUserInfo();
      const after = pointsOf(latest) ?? (await this.queryPoints());
      if (after !== null) before = after;
    } catch (error) {
      if (isSessionError(error)) throw error;
      this.a.ctx.log.warn('签到后刷新用户信息失败：' + (error.message || error));
    }
    if (before === null) before = await this.queryPoints();

    return {
      ok: result.ok,
      alreadyDone: result.alreadyDone,
      message: result.message,
      points: before,
      gain: result.gain === undefined ? null : result.gain,
      signCount: result.signCount === undefined ? null : result.signCount,
    };
  }

  async run() {
    const cached = await this.loadCache();
    if (cached) {
      this.a.ctx.log.info('使用缓存 token');
      try {
        await this.getUserInfo();
      } catch (error) {
        if (!isSessionError(error)) throw error;
        this.a.ctx.log.info('缓存 token 失效，重新登录');
        await this.clearCache();
      }
    }

    if (!this.accessToken) {
      await this.login();
      await this.getUserInfo();
      await this.saveCache();
    }

    try {
      return await this.doTask();
    } catch (error) {
      if (!isSessionError(error)) throw error;
      this.a.ctx.log.info('登录态失效，重新登录后重试一次');
      await this.clearCache();
      await this.login();
      await this.getUserInfo();
      await this.saveCache();
      return this.doTask();
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new GujiaTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired(error.message, { details: error.details || { action: 'register' } });
      }
      if (isSessionError(error)) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    if (typeof result.points === 'number') {
      await ctx.points.sync({
        balance: result.points,
        estimated: false,
        rulesText: '顾家会员每日签到得积分，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: {
        ...(typeof result.points === 'number' ? { pointsAfter: result.points } : {}),
        ...(typeof result.gain === 'number' ? { earned: result.gain } : {}),
      },
      data: {
        balance: result.points,
        gain: result.gain,
        signCount: result.signCount,
      },
    };
  },
  GujiaTask,
  STATUS_LOGGED_IN,
  RegisterRequiredError,
  isSessionError,
  __test: { buildParameterBase, buildParameterSign, pointsOf, isSessionError },
};
