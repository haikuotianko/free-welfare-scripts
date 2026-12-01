'use strict';

/**
 * 加多宝Club（JDB 俱乐部）小程序每日签到。
 *
 * 迁移自青龙脚本 jdbclub.js：
 *   - POST /geement.authjextra/api/v1/loginsession/2weichatmicroprogram 用 code 换 unique_identity
 *   - GET  /geement.authjextra/api/v1/common/nanoprogramauth 用第二个 code 换 apitoken
 *   - GET  /geement.usercenter/api/v1/user/information 查会员状态
 *   - POST /geement.authjextra/api/v1/loginsession/2weichatmicroprogram/getuserphonenumberwithcheckid
 *          用 YYB 手机号授权 code 换 check_id
 *   - POST /geement.usercenter/api/v1/user/informationvbyfiled 注册会员
 *   - GET  /geement.marketingplay/api/v1/signin 查签到活动
 *   - GET  /geement.marketingplay/api/v1/signin/userinfo 查签到状态
 *   - POST /geement.marketingplay/api/v1/signin/signbyuser 签到
 *   - 响应统一壳 { success, msg, data }
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx8371875e443e177f';
const CLIENT_CODE = 'CLI2113448692';
const PAGE_VERSION = '45';
const BASE_URL = 'https://api-mp.jdbchina.com';

const EP_LOGIN = '/geement.authjextra/api/v1/loginsession/2weichatmicroprogram';
const EP_AUTH = '/geement.authjextra/api/v1/common/nanoprogramauth';
const EP_GET_PHONE =
  '/geement.authjextra/api/v1/loginsession/2weichatmicroprogram/getuserphonenumberwithcheckid';
const EP_REGISTER = '/geement.usercenter/api/v1/user/informationvbyfiled';
const EP_USER_INFO = '/geement.usercenter/api/v1/user/information';
const EP_SIGNIN_LIST = '/geement.marketingplay/api/v1/signin';
const EP_SIGNIN_USERINFO = '/geement.marketingplay/api/v1/signin/userinfo';
const EP_SIGNIN_DO = '/geement.marketingplay/api/v1/signin/signbyuser';

const CACHE_KEY = 'auth';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI ' +
  'MiniProgramEnv/Windows WindowsWechat/WMPF';

/** 业务或网络错误。 */
class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

/** 登录态失效，需要重新取 code。 */
class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

/** 账号未注册/注册失败，需要人工在小程序里完成注册。 */
class RegistrationError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RegistrationError';
    this.details = details || { action: 'register' };
  }
}

function short(value, limit = 300) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (!text) return '';
  return text.length > limit ? text.slice(0, limit) + '...' : text;
}

function messageOf(result) {
  const text = result && (result.msg || result.message);
  return text ? String(text) : short(result);
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function formEncode(data = {}) {
  return Object.keys(data)
    .map((key) => encodeURIComponent(key) + '=' + encodeURIComponent(data[key]))
    .join('&');
}

function chinaDateStr() {
  const date = new Date(Date.now() + 8 * 3600 * 1000);
  return (
    date.getUTCFullYear() +
    '-' +
    String(date.getUTCMonth() + 1).padStart(2, '0') +
    '-' +
    String(date.getUTCDate()).padStart(2, '0')
  );
}

function isAuthError(result) {
  const code = Number(result && (result.code || result.status));
  const message = String((result && (result.msg || result.message)) || '');
  if ([401, 403, 4001, 4003].includes(code)) return true;
  return /token|登录|未授权|失效|过期|未登录|鉴权|授权|会话/i.test(message);
}

function isRegisterMessage(message) {
  return /注册|未激活|会员|绑定|手机号/.test(String(message || ''));
}

class JdbClubTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.apitoken = '';
    this.unregistered = false;
    this.registeredNow = false;
  }

  headers(withToken) {
    const headers = {
      'User-Agent': USER_AGENT,
      Accept: '*/*',
      xweb_xhr: '1',
      'Sec-Fetch-Site': 'cross-site',
      'Sec-Fetch-Mode': 'cors',
      'Sec-Fetch-Dest': 'empty',
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
      'Accept-Language': 'zh-CN,zh;q=0.9',
    };
    if (withToken && this.token) {
      headers.unique_identity = this.token;
      headers.apitoken = this.apitoken || this.token;
    }
    return headers;
  }

  async request(method, apiPath, options = {}) {
    const headers = this.headers(options.withToken !== false);
    let rawBody;
    if (options.form) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      rawBody = formEncode(options.form);
    } else if (options.json) {
      headers['Content-Type'] = 'application/json';
      rawBody = JSON.stringify(options.json);
    }

    let response;
    try {
      response = await this.a.request({
        method,
        url: BASE_URL + apiPath,
        headers,
        query: options.params,
        rawBody,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error));
    }

    if (response.data && typeof response.data === 'object') return response.data;
    return { success: false, msg: 'HTTP ' + response.status + '：' + short(response.data) };
  }

  async loadCache() {
    const cached = await this.a.cacheGet(CACHE_KEY, null);
    if (cached && cached.token) {
      this.token = String(cached.token);
      this.apitoken = String(cached.apitoken || cached.token);
      return true;
    }
    return false;
  }

  async saveCache() {
    if (!this.token) return;
    await this.a.cacheSet(
      CACHE_KEY,
      {
        token: this.token,
        apitoken: this.apitoken,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    this.apitoken = '';
    await this.a.cacheDelete(CACHE_KEY);
  }

  async login() {
    const loginCode = await this.a.getCode({ appId: MINI_APP_ID });
    const result = await this.request('POST', EP_LOGIN, {
      form: { jscode: loginCode, app_id: MINI_APP_ID, client_code: CLIENT_CODE },
      withToken: false,
    });
    const token = result && result.data && result.data.token;
    if (!token) {
      throw new RegistrationError(
        '登录未返回 token（该微信号可能未注册加多宝Club）：' + short(result),
        { action: 'register', step: 'login' },
      );
    }
    this.token = String(token);
    this.a.ctx.log.info('登录成功');

    // 第二个 code 换 apitoken，失败则用 token 兜底。
    try {
      const authCode = await this.a.getCode({ appId: MINI_APP_ID });
      const authResult = await this.request('GET', EP_AUTH, {
        params: { app_id: MINI_APP_ID, client_code: CLIENT_CODE, jscode: authCode },
        withToken: false,
      });
      this.apitoken =
        authResult && authResult.data ? String(authResult.data) : this.token;
    } catch (error) {
      this.a.ctx.log.warn('apitoken 获取异常，用 token 兜底：' + (error.message || error));
      this.apitoken = this.token;
    }

    await this.saveCache();
  }

  /**
   * 青龙脚本走 wx_server /wx/getphonenumber 取手机号授权 code，
   * 平台等价能力是 ctx.yyb.getPhoneAuth({ appId })。
   */
  async getPhoneCode() {
    let auth;
    try {
      auth = await this.a.ctx.yyb.getPhoneAuth({ appId: MINI_APP_ID });
    } catch (error) {
      this.a.ctx.log.warn('获取手机号授权失败：' + (error.message || error));
      return '';
    }
    if (!auth) {
      this.a.ctx.log.warn('YYB 未返回手机号授权数据');
      return '';
    }

    let nested = auth.data;
    if (typeof nested === 'string') {
      try {
        nested = JSON.parse(nested);
      } catch (error) {
        nested = null;
      }
    }
    const raw = auth.raw && typeof auth.raw === 'object' ? auth.raw : {};
    const nestedObject = nested && typeof nested === 'object' ? nested : {};
    const result = auth.result && typeof auth.result === 'object' ? auth.result : {};
    const code =
      auth.code ||
      auth.authCode ||
      auth.phoneCode ||
      raw.code ||
      nestedObject.code ||
      nestedObject.phoneCode ||
      result.code ||
      result.phoneCode;
    if (!code || typeof code !== 'string') {
      this.a.ctx.log.warn('YYB 未返回手机号授权 code');
      return '';
    }
    return code;
  }

  async ensureMember() {
    const info = await this.request('GET', EP_USER_INFO);
    if (!info || !info.success) {
      const message = messageOf(info);
      if (isAuthError(info)) throw new SessionExpiredError(message);
      this.a.ctx.log.warn('查询用户信息失败：' + message);
      return false;
    }

    const userData = info.data || {};
    const memberInfo = userData.extra_memberinfo || {};
    if (memberInfo.member_status === 1) {
      const memberId = (memberInfo.memberdto || {}).m_id || '';
      this.a.ctx.log.info('已是会员' + (memberId ? '（ID: ' + memberId + '）' : ''));
      return true;
    }

    this.a.ctx.log.info('尚未注册会员，尝试手机验证 + 注册');
    const phoneCode = await this.getPhoneCode();
    if (!phoneCode) {
      this.unregistered = true;
      return false;
    }

    const phoneResult = await this.request('POST', EP_GET_PHONE, {
      form: { code: phoneCode, app_id: MINI_APP_ID, client_code: CLIENT_CODE },
    });
    if (!phoneResult || !phoneResult.success) {
      this.a.ctx.log.warn('手机号验证失败：' + messageOf(phoneResult));
      this.unregistered = true;
      return false;
    }

    const checkId = phoneResult.data && phoneResult.data.check_id;
    const phoneNumber = (phoneResult.data && phoneResult.data.phone_number) || '';
    if (!checkId) {
      this.a.ctx.log.warn('手机号验证未返回 check_id');
      this.unregistered = true;
      return false;
    }

    const registerResult = await this.request('POST', EP_REGISTER, {
      json: {
        custom_fields: phoneNumber ? [{ id: 'phone', field_valuestr: phoneNumber }] : [],
        register_member: true,
        register_member_phonenumbercheckdto: { system_checkid: checkId },
        member_sourceinfo: {
          source_key01: 'jdbmember001',
          source_key02: '加多宝小程序虚拟门店',
          source_key03: '',
          source_key04: '',
        },
      },
    });
    if (registerResult && registerResult.success) {
      const memberId =
        (registerResult.data && registerResult.data.register_member_result
          ? registerResult.data.register_member_result.member_id
          : '') || '';
      this.a.ctx.log.info('注册会员成功' + (memberId ? '（ID: ' + memberId + '）' : ''));
      this.registeredNow = true;
      return true;
    }

    this.a.ctx.log.warn('注册会员失败：' + messageOf(registerResult));
    this.unregistered = true;
    return false;
  }

  async signin(retry = true) {
    const list = await this.request('GET', EP_SIGNIN_LIST, {
      params: { status: 30, pageNum: 1, pageSize: 1 },
    });
    if (!list || !list.success) {
      const message = messageOf(list);
      if (isAuthError(list)) {
        if (retry) {
          this.a.ctx.log.info('会话失效，重新登录后重试');
          await this.clearCache();
          await this.login();
          return this.signin(false);
        }
        throw new SessionExpiredError(message);
      }
      return {
        ok: false,
        alreadyDone: false,
        message: '获取签到活动失败：' + message,
        data: { response: list },
      };
    }

    const activities = Array.isArray(list.data) ? list.data : [];
    if (!activities.length) {
      return { ok: false, alreadyDone: false, message: '暂无进行中的签到活动', data: {} };
    }
    const activityId = activities[0] && activities[0].activitydto && activities[0].activitydto.id;
    if (!activityId) {
      return {
        ok: false,
        alreadyDone: false,
        message: '签到失败：活动未返回 ID',
        data: { response: list },
      };
    }
    this.a.ctx.log.info('签到活动 ID：' + activityId);

    const userInfo = await this.request('GET', EP_SIGNIN_USERINFO, {
      params: { task_id: activityId },
    });
    let totalDays = 0;
    let alreadyDone = false;
    if (userInfo && userInfo.success) {
      const data = userInfo.data || {};
      totalDays = numeric(data.total_signindays) || 0;
      const continuityDays = numeric(data.continuity_signindays) || 0;
      this.a.ctx.log.info('累计 ' + totalDays + ' 天，连续 ' + continuityDays + ' 天');
      const latest = String(data.latest_signin_time || '');
      if (latest.startsWith(chinaDateStr())) alreadyDone = true;
    } else if (isAuthError(userInfo)) {
      if (retry) {
        this.a.ctx.log.info('会话失效，重新登录后重试');
        await this.clearCache();
        await this.login();
        return this.signin(false);
      }
      throw new SessionExpiredError(messageOf(userInfo));
    }

    if (alreadyDone) {
      return {
        ok: true,
        alreadyDone: true,
        message: '今日已签到（累计 ' + totalDays + ' 天）',
        data: { totalDays },
      };
    }

    const result = await this.request('POST', EP_SIGNIN_DO, {
      form: { task_id: activityId },
    });
    if (result && result.success) {
      return {
        ok: true,
        alreadyDone: false,
        message: '签到成功（累计 ' + (totalDays + 1) + ' 天）',
        data: { totalDays: totalDays + 1 },
      };
    }

    const message = messageOf(result);
    if (/已完成签到|已经签到|已签|重复/.test(String(message))) {
      return {
        ok: true,
        alreadyDone: true,
        message: '今日已签到（' + message + '）',
        data: { totalDays },
      };
    }
    if (isAuthError(result)) {
      if (retry) {
        this.a.ctx.log.info('会话失效，重新登录后重试');
        await this.clearCache();
        await this.login();
        return this.signin(false);
      }
      throw new SessionExpiredError(message);
    }
    return {
      ok: false,
      alreadyDone: false,
      message: '签到失败：' + message,
      data: { response: result },
    };
  }

  async ensureLogin() {
    if (await this.loadCache()) {
      this.a.ctx.log.info('使用缓存 token');
      return;
    }
    await this.login();
  }

  async run() {
    await this.ensureLogin();

    let isMember = false;
    try {
      isMember = await this.ensureMember();
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) throw error;
      this.a.ctx.log.info('登录态失效，重新登录后重试');
      await this.clearCache();
      await this.login();
      isMember = await this.ensureMember();
    }

    if (!isMember && this.unregistered) {
      this.a.ctx.log.warn('该微信号还未注册会员，仍尝试签到一次');
    }

    const result = await this.signin();
    if (!result.ok && (this.unregistered || isRegisterMessage(result.message))) {
      throw new RegistrationError('该微信号还未在加多宝Club 注册会员：' + result.message, {
        action: 'register',
        step: 'signin',
      });
    }
    return result;
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new JdbClubTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegistrationError) {
        throw ctx.manualRequired(error.message, {
          details: { action: 'register', ...(error.details || {}) },
        });
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    const totalDays =
      result.data && typeof result.data.totalDays === 'number' ? result.data.totalDays : undefined;
    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: totalDays === undefined ? undefined : { signDays: totalDays },
      data: result.data,
    };
  },
  JdbClubTask,
  RegistrationError,
  SessionExpiredError,
  __test: { chinaDateStr, formEncode, isAuthError, numeric },
};
