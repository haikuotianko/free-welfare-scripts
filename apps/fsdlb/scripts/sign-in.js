'use strict';

/**
 * 逢三得利吧小程序每日签到。
 *
 * 迁移自青龙脚本 fsdlb.js：
 *   - POST /user/login/wx-jc 用微信 code 登录，token 缓存在 ctx.cache
 *   - GET /user/auth/member/integral/union/flow/list 查询积分
 *   - POST /coupon/auth/signIn 签到
 *   - 请求头、成功码 code=200、token 失效判断保持原脚本
 *
 * 解包确认的注册接口：POST /user/login/register-by-phone
 *   （code + openIdOrUserId + payOpenId + appPublishType + iv + encryptedData）
 * 仅在签到/积分接口明确提示未注册时，用 YYB 手机号授权数据尝试自动注册。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxb33ed03c6c715482';
const MERCHANT_APP_NAME = '20230130307725';
const TEMPLATE_VERSION = '0.6.4';
const X_VERSION = '2.3.5';
const CLIENT_ID = 'saas-wechat-app';
const APP_PUBLISH_TYPE = 1;
const MINIAPP_ID = 159;
const API_BASE = 'https://xiaodian.miyatech.com/api';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) MicroMessenger/3.9.12 MiniProgramEnv/Windows WindowsWechat/WMPF';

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

/** 服务端要求先注册（手机号入会）。 */
class RegisterRequiredError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RegisterRequiredError';
    this.details = details || {};
  }
}

/** 从登录/注册响应里取 token。 */
function pickToken(data) {
  const source = data || {};
  const tokenInfo = source.tokenInfo || {};
  return (
    tokenInfo.access_token ||
    source.accessToken ||
    source.access_token ||
    source.token ||
    ''
  );
}

/** 业务成功码为字符串 "200"。 */
function isSuccess(result) {
  return String(result && result.code) === '200';
}

/** 判断是否为 token 失效。 */
function isTokenError(error) {
  const code = error && error.code;
  const message = String((error && error.message) || '');
  if (['401', '403', 'M401', 'M403'].includes(String(code))) return true;
  return /401|403|M401|M403|token|登录|授权|未登录|无效|过期/i.test(message);
}

/** 是否为“需要注册”的提示。 */
function isRegisterError(error) {
  const code = String((error && error.code) || '');
  if (code === 'U1204') return true;
  const message = String((error && error.message) || '');
  return /未注册|请先注册|会员注册|注册会员|未找到用户|绑定手机|手机号.*(未|授权|注册)/.test(message);
}

/** 取数字，失败返回 null。 */
function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

class FsdlbTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.userInfo = {};
  }

  headers(extra = {}, auth = true) {
    const headers = {
      componentSend: '1',
      'HH-FROM': MERCHANT_APP_NAME,
      'HH-APP': MINI_APP_ID,
      'HH-VERSION': TEMPLATE_VERSION,
      'X-VERSION': X_VERSION,
      'Content-Type': 'application/json',
      appPublishType: APP_PUBLISH_TYPE,
      'HH-CI': CLIENT_ID,
      'MARKETING-PLAN-NO': '',
      'USER-ENTRANCE-CHANNEL': '',
      'USER-ENTRANCE-CHANNEL-KEY': '',
      'ONE-ID': this.userInfo.oneId ? String(this.userInfo.oneId) : '',
      groupPosId: '',
      'User-Agent': USER_AGENT,
      ...extra,
    };
    if (auth && this.token) headers.Authorization = 'bearer ' + this.token;
    return headers;
  }

  async request(options) {
    const method = String(options.method || 'GET').toUpperCase();
    const path = String(options.path || '');
    let response;
    try {
      response = await this.a.request({
        method,
        url: API_BASE + (path.startsWith('/') ? path : '/' + path),
        headers: this.headers({}, options.auth !== false),
        query: options.params,
        body: method === 'GET' ? undefined : options.data,
        timeoutMs: 15000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    const result = response.data || {};
    if (response.status !== 200) {
      throw new ApiError(
        'HTTP ' + response.status + '：' + JSON.stringify(result).slice(0, 200),
        result.code,
        response.status,
      );
    }
    if (!isSuccess(result)) {
      const error = new ApiError(
        result.msg || result.message || JSON.stringify(result).slice(0, 200),
        result.code,
        response.status,
      );
      if (isTokenError(error)) throw new SessionExpiredError(error.message);
      if (isRegisterError(error)) throw new RegisterRequiredError(error.message);
      throw error;
    }
    return result.data;
  }

  applyAuth(data) {
    this.token = pickToken(data);
    this.userInfo = (data && (data.thirdUsrIf || data.userInfo)) || this.userInfo || {};
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (cached && cached.accessToken) {
      this.token = String(cached.accessToken);
      this.userInfo = cached.userInfo || {};
      return true;
    }
    return false;
  }

  async saveCache() {
    if (!this.token) return;
    await this.a.cacheSet(
      'auth',
      {
        accessToken: this.token,
        userInfo: this.userInfo,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    this.userInfo = {};
    await this.a.cacheDelete('auth');
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const data = await this.request({
      method: 'POST',
      path: '/user/login/wx-jc',
      auth: false,
      data: {
        jsCode: code,
        clientId: CLIENT_ID,
        myUnionId: '',
        appPublishType: APP_PUBLISH_TYPE,
      },
    });
    this.applyAuth(data);
    if (!this.token) throw new ApiError('登录响应未返回 token');
    await this.saveCache();
    this.a.ctx.log.info('登录成功');
  }

  /**
   * 手机号授权注册（仅服务端明确要求注册时调用）。
   * 接口来自解包 authLogin 页：register-by-phone。
   */
  async register() {
    const ctx = this.a.ctx;
    let phoneAuth = null;
    try {
      phoneAuth = await ctx.yyb.getPhoneAuth({ appId: MINI_APP_ID });
    } catch (error) {
      throw new RegisterRequiredError(
        '获取手机号授权失败：' + (error && error.message ? error.message : String(error)),
        { step: 'getPhoneAuth' },
      );
    }

    const encryptedData = phoneAuth && String(phoneAuth.encryptedData || '');
    const iv = phoneAuth && String(phoneAuth.iv || '');
    if (!encryptedData || !iv) {
      throw new RegisterRequiredError('该微信号还未注册会员，YYB 未返回手机号授权数据', {
        step: 'getPhoneAuth',
        resultKeys: phoneAuth && typeof phoneAuth === 'object' ? Object.keys(phoneAuth) : [],
      });
    }

    const code = await this.a.getCode({ appId: MINI_APP_ID });
    let data;
    try {
      data = await this.request({
        method: 'POST',
        path: '/user/login/register-by-phone',
        auth: false,
        data: {
          code,
          openIdOrUserId: this.userInfo.oid || '',
          payOpenId: this.userInfo.payOpenId || '',
          appPublishType: APP_PUBLISH_TYPE,
          iv,
          encryptedData,
        },
      });
    } catch (error) {
      throw new RegisterRequiredError(
        '自动注册失败：' + (error && error.message ? error.message : String(error)),
        { step: 'register', code: error && error.code },
      );
    }

    this.applyAuth(data);
    if (!this.token) {
      // 该接口在部分账号上只创建会员、不下发 token，重新登录一次即可。
      this.a.ctx.log.info('注册响应未返回 token，重新登录获取');
      try {
        await this.login();
      } catch (error) {
        throw new RegisterRequiredError(
          '注册后重新登录失败：' + (error && error.message ? error.message : String(error)),
          { step: 'relogin', code: error && error.code },
        );
      }
    }
    if (!this.token) {
      throw new RegisterRequiredError('注册接口未返回 token', { step: 'register' });
    }
    await this.saveCache();
    this.a.ctx.log.info('手机号授权注册成功');
  }

  async checkToken() {
    try {
      await this.request({
        path: '/user/auth/member/integral/union/flow/list',
        params: { pageNo: 1, pageSize: 1, dataType: 'SCORE' },
      });
      return true;
    } catch (error) {
      if (error instanceof RegisterRequiredError) throw error;
      return false;
    }
  }

  async queryPoints() {
    const data = await this.request({
      path: '/user/auth/member/integral/union/flow/list',
      params: { pageNo: 1, pageSize: 10, dataType: 'SCORE' },
    });
    const balance = numeric(data && data.totalScore);
    this.a.ctx.log.info('总积分：' + (balance === null ? '未知' : balance));
    return { balance, data };
  }

  async sign() {
    try {
      const data = await this.request({
        method: 'POST',
        path: '/coupon/auth/signIn',
        data: { miniappId: MINIAPP_ID },
      });
      const reward = data && data.integralToastText ? String(data.integralToastText) : '';
      return {
        ok: true,
        alreadyDone: false,
        message: '签到成功' + (reward ? '：' + reward : ''),
      };
    } catch (error) {
      if (error instanceof SessionExpiredError || error instanceof RegisterRequiredError) {
        throw error;
      }
      if (/已签到|已签|重复/.test(String(error.message || ''))) {
        return { ok: true, alreadyDone: true, message: '今日已签到' };
      }
      return { ok: false, alreadyDone: false, message: '签到失败：' + (error.message || error) };
    }
  }

  async execute() {
    const before = await this.queryPoints();
    const sign = await this.sign();
    const after = await this.queryPoints();
    return {
      ...sign,
      pointsBefore: before.balance,
      pointsAfter: after.balance,
      data: {
        balance: after.balance,
        pointsBefore: before.balance,
        nickname: this.userInfo.nickname || undefined,
      },
    };
  }

  async run() {
    const cached = await this.loadCache();
    if (cached) {
      this.a.ctx.log.info('使用缓存 token');
      if (!(await this.checkToken())) {
        this.a.ctx.log.info('缓存 token 失效，重新登录');
        await this.clearCache();
      }
    }

    if (!this.token) await this.login();

    try {
      return await this.execute();
    } catch (error) {
      if (error instanceof RegisterRequiredError || isRegisterError(error)) {
        this.a.ctx.log.info('需要注册会员，尝试手机号授权注册');
        await this.register();
        return this.execute();
      }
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
    const task = new FsdlbTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired('逢三得利吧需要先完成会员注册：' + error.message, {
          details: { action: 'register', ...(error.details || {}) },
        });
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    const balance = result.data && typeof result.data.balance === 'number' ? result.data.balance : null;
    if (balance !== null) {
      await ctx.points.sync({
        balance,
        estimated: false,
        rulesText: '逢三得利吧每日签到积分，具体以小程序页面为准',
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
              pointsBefore:
                typeof result.data.pointsBefore === 'number' ? result.data.pointsBefore : undefined,
              pointsAfter: balance,
            },
      data: result.data,
    };
  },
  FsdlbTask,
  RegisterRequiredError,
  SessionExpiredError,
  __test: { pickToken, isSuccess, isTokenError, isRegisterError, numeric },
};
