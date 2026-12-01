'use strict';

/**
 * 老板电器 ROKI 小程序签到。
 *
 * 迁移自青龙脚本 roki.js：
 *   - wx code -> /user/login 换 token，缓存优先，失效后重新登录
 *   - 请求头保留 app-id / timestamp / nonce / secret / signature / app-version
 *   - signature = encodeURIComponent(HMAC-SHA256(base64(签名串), SIGN_SECRET))
 *   - 签到前用 /user/profile 的 todayIsCheckIn 判断，签到后同步 /user/member/points
 *   - 未绑定手机号时，仅 ctx.input.action === 'register' 才走手机号授权绑定
 *     （PUT /user/setting/wx-bind-phone），默认签到流程不强制注册
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxba70fb8e3eb3aab9';
const API_BASE = 'https://aio.myroki.com/api/v1/mini-app';
const APP_ENV = 'release';
const ROKI_APP_ID = 'roki_app';
const SIGN_SECRET = 'ee8694419924a22f04ac0e01368683521daa659f';
const AES_SECRET = '1234567890123456';
const APP_VERSION = 5000;
const PAGE_VERSION = '454';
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

/** 自动注册失败。 */
class RegistrationError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RegistrationError';
    this.details = details || { action: 'register' };
  }
}

/** 原脚本的签名串：按对象枚举顺序拼接 key=value。 */
function getSignString(params) {
  return Object.keys(params)
    .map((key) => `${key}=${params[key]}`)
    .join('&');
}

/** 原脚本的请求签名，保留 encodeURIComponent。 */
function signRequest(crypto, timestamp) {
  const payload = {
    aesEncryptSecret: AES_SECRET,
    appId: ROKI_APP_ID,
    nonce: AES_SECRET,
    secret: SIGN_SECRET,
    timestamp,
  };
  const raw = getSignString(payload);
  return encodeURIComponent(crypto.hmac('sha256', SIGN_SECRET, raw, 'base64'));
}

/** 判断响应是否为 token 失效。 */
function isTokenError(error) {
  const code = String((error && error.code) || '');
  const message = String((error && error.message) || error || '');
  return ['401', '10001'].includes(code) || /token|登录|授权|401|10001|unauthorized/i.test(message);
}

/** 取数字，失败返回 null。 */
function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** 从积分接口响应里取余额。 */
function pointsOf(data) {
  if (data === undefined || data === null) return null;
  if (typeof data === 'number' || typeof data === 'string') return numeric(data);
  return numeric(data.point ?? data.points ?? data.availablePoints ?? data.totalPoints);
}

class RokiTask {
  constructor(adapter, action) {
    this.a = adapter;
    this.action = String(action || '');
    this.token = '';
    this.aiToken = '';
    this.expireTime = 0;
    this.profile = {};
    this.userId = '';
  }

  headers(timestamp, skipToken) {
    return {
      'User-Agent': USER_AGENT,
      Referer: `https://servicewechat.com/${MINI_APP_ID}/${PAGE_VERSION}/page-frame.html`,
      Accept: 'application/json, text/plain, */*',
      'Content-type': 'application/json',
      'X-App-Env': APP_ENV,
      'X-USER-TOKEN': skipToken ? '' : this.token,
      'app-id': ROKI_APP_ID,
      timestamp: String(timestamp),
      nonce: AES_SECRET,
      secret: AES_SECRET,
      signature: signRequest(this.a.ctx.crypto, timestamp),
      'app-version': String(APP_VERSION),
    };
  }

  async request({ method = 'GET', path, query, body, skipToken = false }) {
    const upperMethod = String(method).toUpperCase();
    const timestamp = Date.now();
    let response;
    try {
      response = await this.a.request({
        method: upperMethod,
        url: API_BASE + path,
        headers: this.headers(timestamp, skipToken),
        query: upperMethod === 'GET' ? query : undefined,
        body: upperMethod === 'GET' ? undefined : body || {},
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    const result = response.data && typeof response.data === 'object' ? response.data : {};
    if (response.status !== 200) {
      throw new ApiError(
        'HTTP ' + response.status + '：' + JSON.stringify(result).slice(0, 200),
        result.code,
        response.status,
      );
    }

    const code = result.code;
    if (code !== undefined && code !== null && !['200', '0'].includes(String(code))) {
      const error = new ApiError(
        result.message || result.msg || JSON.stringify(result).slice(0, 200),
        code,
        response.status,
      );
      if (isTokenError(error)) throw new SessionExpiredError(error.message);
      throw error;
    }
    return result;
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (!cached || !cached.token) return false;
    const expireTime = Number(cached.expireTime || 0);
    if (expireTime && expireTime <= Date.now() + 60 * 1000) return false;
    this.token = String(cached.token);
    this.aiToken = String(cached.aiToken || '');
    this.expireTime = expireTime;
    this.userId = String(cached.userId || '');
    return true;
  }

  async saveCache() {
    if (!this.token) return;
    await this.a.cacheSet(
      'auth',
      {
        token: this.token,
        aiToken: this.aiToken,
        expireTime: this.expireTime,
        userId: this.userId,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    this.aiToken = '';
    this.expireTime = 0;
    this.userId = '';
    this.profile = {};
    await this.a.cacheDelete('auth');
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const result = await this.request({
      method: 'POST',
      path: '/user/login',
      skipToken: true,
      body: { code, param: { 'qr-code': '' } },
    });
    const data = result.data || {};
    const token = String(data.token || '');
    if (!token) throw new ApiError('登录响应未返回 token', result.code, 200);
    this.token = token;
    this.aiToken = String(data.aiToken || '');
    this.expireTime = Number(data.expireTime || 0);
    await this.saveCache();
    this.a.ctx.log.info('登录成功');
  }

  async fetchProfile(verbose = true) {
    const result = await this.request({ path: '/user/profile' });
    this.profile = result.data && typeof result.data === 'object' ? result.data : {};
    this.userId = String(this.profile.id || this.userId || '');
    await this.saveCache();
    if (verbose) {
      const name =
        this.profile.nickName ||
        this.profile.nickname ||
        this.profile.name ||
        this.profile.id ||
        '未知';
      const points = numeric(this.profile.points ?? this.profile.memberPoints);
      const signed = Number(this.profile.todayIsCheckIn) === 1 || this.profile.todayIsCheckIn === true;
      this.a.ctx.log.info(
        `用户：${name}，积分：${points === null ? '未知' : points}，今日签到：${signed ? '是' : '否'}`,
      );
    }
    return this.profile;
  }

  async checkToken() {
    try {
      await this.fetchProfile(false);
      return true;
    } catch (error) {
      if (isTokenError(error)) return false;
      throw error;
    }
  }

  /** 绑定手机号并完成会员注册（仅 register 动作）。 */
  async register() {
    let phoneAuth;
    try {
      phoneAuth = await this.a.ctx.yyb.getPhoneAuth({ appId: MINI_APP_ID });
    } catch (error) {
      throw new RegistrationError(
        '获取手机号授权失败：' + (error && error.message ? error.message : String(error)),
        { action: 'register', step: 'getPhoneAuth' },
      );
    }

    const code = String((phoneAuth && (phoneAuth.code || phoneAuth.authCode)) || '').trim();
    if (!code) {
      throw new RegistrationError('YYB 未返回手机号授权 code，无法自动注册', {
        action: 'register',
        step: 'getPhoneAuth',
        resultKeys: phoneAuth && typeof phoneAuth === 'object' ? Object.keys(phoneAuth) : [],
      });
    }

    // 小程序在 bindPhone 前由 handleLoginParams 生成的入会参数（app.js）。
    const memberRegister = {
      enrollMethod: '28',
      recruitmentDepartment: 'OPERATION',
      registerShopName: '',
      registerGuide: '',
      marketingCenter: '',
      enrollDetail: '',
      scene: '',
      province: '',
      city: '',
      district: '',
    };

    const result = await this.request({
      method: 'PUT',
      path: '/user/setting/wx-bind-phone',
      body: { code, memberRegister },
    });

    const profile = await this.fetchProfile(false);
    if (!profile.mobile) {
      throw new RegistrationError('绑定手机号接口未返回手机号，注册可能未完成', {
        action: 'register',
        step: 'bindPhone',
        code: result.code,
      });
    }
    this.a.ctx.log.info('手机号绑定成功，会员注册完成');
  }

  async signIn() {
    const signed =
      Number(this.profile.todayIsCheckIn) === 1 || this.profile.todayIsCheckIn === true;
    if (signed) {
      return { ok: true, alreadyDone: true, message: '今日已签到', gain: null };
    }

    try {
      const result = await this.request({
        method: 'POST',
        path: '/user/check-in-record/check-in',
        body: {},
      });
      await this.fetchProfile(false);
      return {
        ok: true,
        alreadyDone: false,
        message: result.message || result.msg || '签到成功',
        gain: null,
      };
    } catch (error) {
      if (isTokenError(error)) throw error;
      return {
        ok: false,
        alreadyDone: false,
        message: '签到失败：' + (error.message || error),
        gain: null,
      };
    }
  }

  async getRecentSignIn() {
    try {
      const result = await this.request({ path: '/user/check-in-record/recent/record' });
      const data = result.data || {};
      const days = data.consecutiveDays ?? data.continuousDays ?? data.days;
      if (days !== undefined && days !== null) {
        this.a.ctx.log.info(`连续签到：${days} 天`);
        return numeric(days);
      }
    } catch (error) {
      this.a.ctx.log.warn('查询签到记录失败：' + (error.message || error));
    }
    return null;
  }

  async getMemberPoints() {
    try {
      const result = await this.request({ path: '/user/member/points' });
      const points = pointsOf(result.data);
      if (points !== null) return points;
    } catch (error) {
      if (isTokenError(error)) throw error;
      this.a.ctx.log.warn('查询会员积分失败：' + (error.message || error));
    }
    return numeric(this.profile.points ?? this.profile.memberPoints);
  }

  async doTask() {
    const sign = await this.signIn();
    const days = await this.getRecentSignIn();
    const points = await this.getMemberPoints();
    return { ...sign, points, days };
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
    let profile = await this.fetchProfile();

    if (this.action === 'register') {
      if (profile.mobile) {
        this.a.ctx.log.info('账号已绑定手机号，无需重复注册');
      } else {
        await this.register();
        profile = await this.fetchProfile(false);
      }
    } else if (!profile.mobile) {
      this.a.ctx.log.warn('账号未绑定手机号，可执行 register 动作完成会员注册');
    }

    try {
      return await this.doTask();
    } catch (error) {
      if (!(error instanceof SessionExpiredError) && !isTokenError(error)) throw error;
      this.a.ctx.log.info('登录态失效，重新登录后重试一次');
      await this.clearCache();
      await this.login();
      await this.fetchProfile(false);
      return this.doTask();
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const action = ctx.input && typeof ctx.input.action === 'string' ? ctx.input.action : '';
    const task = new RokiTask(adapter, action);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegistrationError) {
        throw ctx.manualRequired(error.message, { details: error.details || { action: 'register' } });
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    const balance = typeof result.points === 'number' ? result.points : null;
    if (balance !== null) {
      await ctx.points.sync({
        balance,
        estimated: false,
        rulesText: '老板电器 ROKI 每日签到得积分，具体以小程序积分规则为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: {
        ...(balance === null ? {} : { pointsAfter: balance }),
        ...(typeof result.days === 'number' ? { continuousDays: result.days } : {}),
      },
      data: {
        balance,
        consecutiveDays: result.days,
        nickname: task.profile.nickName || task.profile.nickname || null,
      },
    };
  },
  RokiTask,
  RegistrationError,
  SessionExpiredError,
  __test: { getSignString, signRequest, isTokenError, numeric, pointsOf },
};
