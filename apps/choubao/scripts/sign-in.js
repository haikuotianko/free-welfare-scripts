'use strict';

/**
 * 臭宝乐园小程序签到。
 *
 * 迁移自青龙脚本 choubao.js，并对照解包 pages/signIn/signIn.js：
 *   - code 换 apiToken，Authorization 头按小程序写法为 "Bearer" + token（无空格）
 *   - getMemberUser / checkSignNum / daySign 接口与请求体保持不变
 *   - 签到前按小程序逻辑检查 agreeOn + 手机号；未注册时提示一键注册
 *   - 注册 = POST bindPhoneNumber（手机号授权 code）+ POST agreeOn（未同意时）
 *   - 签到成功 data 为本次获得的嗦粉币
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx2206cca563f6f937';
const API_BASE = 'https://cb-bags-slb.weinian.com.cn';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI ' +
  'MiniProgramEnv/Windows WindowsWechat/WMPF WindowsWechat(0x63090a13) ' +
  'UnifiedPCWindowsWechat(0xf254173b) XWEB/19027';

/** 业务或网络错误。 */
class ApiError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
  }
}

/** 登录态失效，需要重新取 code。 */
class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function normalizeToken(value) {
  return String(value || '').replace(/^Bearer\s*/i, '');
}

function firstString(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      return String(value).trim();
    }
  }
  return '';
}

function isTokenMessage(message) {
  return /token|登录|授权|失效|过期|401|403|请重新登录/i.test(String(message || ''));
}

function isAlreadySigned(message) {
  return /已签|已经签|签到过|重复|今日已签|今天已签/i.test(String(message || ''));
}

function isRegistered(user) {
  return Boolean(user && user.agreeOn && !user.mobileLogoffStatus && user.mobile);
}

/** 解析服务端时间，未带时区的时间按 UTC 处理（小程序 UTCToLocalFormat 同样按 UTC 解析）。 */
function parseServerTime(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number') return new Date(value);
  const text = String(value).trim();
  if (/^\d{10}$/.test(text)) return new Date(Number(text) * 1000);
  if (/^\d{13}$/.test(text)) return new Date(Number(text));
  let normalized = text;
  if (!/[zZ]$|[+-]\d{2}:?\d{2}$/.test(normalized)) {
    normalized = normalized.replace(' ', 'T') + 'Z';
  }
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** 以北京时间（UTC+8）计算日期，避免运行环境时区不是 +8。 */
function shanghaiDateString(value) {
  const date = value instanceof Date ? value : parseServerTime(value);
  if (!date || Number.isNaN(date.getTime())) return '';
  return new Date(date.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function isSignedToday(lastSignTime) {
  const signed = shanghaiDateString(lastSignTime);
  return Boolean(signed) && signed === shanghaiDateString(new Date());
}

/** 从 YYB 手机号授权结果里取手机号 code（不要拿手机号当 code）。 */
function phoneCodeOf(auth) {
  if (!auth) return '';
  let source = auth;
  if (typeof auth.data === 'string') {
    try {
      const parsed = JSON.parse(auth.data);
      if (parsed && typeof parsed === 'object') source = { ...auth, ...parsed };
    } catch (error) {
      // 忽略，继续用顶层字段。
    }
  } else if (auth.data && typeof auth.data === 'object') {
    source = { ...auth, ...auth.data };
  }
  return firstString(
    source.code,
    source.authCode,
    source.phoneCode,
    source.result && source.result.code,
    source.result && source.result.authCode,
  );
}

class ChoubaoTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.user = {};
  }

  headers(auth = true) {
    const headers = {
      accept: '*/*',
      'accept-language': 'zh-CN,zh;q=0.9',
      'content-type': 'application/json',
      'user-agent': USER_AGENT,
    };
    if (auth && this.token) headers.authorization = 'Bearer' + this.token;
    return headers;
  }

  async request(path, options = {}) {
    const method = String(options.method || 'POST').toUpperCase();
    const auth = options.auth !== false;

    let response;
    try {
      response = await this.a.request({
        method,
        baseURL: API_BASE,
        path,
        headers: this.headers(auth),
        body: options.body === undefined ? {} : options.body,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code);
    }

    const result = response.data && typeof response.data === 'object' ? response.data : {};
    const status = numeric(result.status);
    const message = String(
      result.msg || result.message || JSON.stringify(result).slice(0, 200) || 'HTTP ' + response.status,
    );

    if (response.status === 401 || response.status === 403 || status === 401 || status === 403) {
      throw new SessionExpiredError(message);
    }
    if (response.status !== 200) {
      throw new ApiError('HTTP ' + response.status + '：' + message, response.status);
    }
    if (status !== 200) {
      if (isTokenMessage(message)) throw new SessionExpiredError(message);
      throw new ApiError(message, status);
    }
    return result.data;
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (cached && cached.token) {
      this.token = normalizeToken(cached.token);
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

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const data = await this.request('/bff/v1/auth/wechatLogin', {
      auth: false,
      body: { loginCode: code },
    });
    const token = normalizeToken(
      typeof data === 'string' ? data : data && (data.token || data.tokenValue || data.accessToken),
    );
    if (!token) throw new ApiError('登录响应缺少 token');
    this.token = token;
    await this.saveCache();
    this.a.ctx.log.info('登录成功');
  }

  async getUser() {
    const data = await this.request('/wnuser/v1/memberUser/getMemberUser');
    this.user = data && typeof data === 'object' ? data : {};
    return this.user;
  }

  async checkSignNum() {
    try {
      await this.request('/wnuser/v1/memberUser/checkSignNum');
    } catch (error) {
      if (error instanceof SessionExpiredError) throw error;
      this.a.ctx.log.warn('查询签到状态失败：' + (error.message || error));
    }
  }

  /** 埋点与青龙脚本保持一致；失败不影响签到。 */
  async track() {
    try {
      await this.request('/member/v1/memberBuryPoint/add', {
        body: {
          appletVersion: '2.0.31',
          phoneSystem: 'Windows Unknown x64',
          phoneModel: 'microsoft',
          functionName: '签到',
          module: '首页',
          linkUrl: 'pages/signIn/signIn',
          secondPage: '',
        },
      });
    } catch (error) {
      this.a.ctx.log.debug('埋点失败：' + (error.message || error));
    }
  }

  async register() {
    const ctx = this.a.ctx;
    let user = await this.getUser();

    // 小程序点击“同意并签到”时会调用 agreeOn，返回新的 apiToken。
    if (!user.agreeOn) {
      let data;
      try {
        data = await this.request('/wnuser/v1/memberUser/agreeOn');
      } catch (error) {
        if (error instanceof SessionExpiredError) throw error;
        throw ctx.manualRequired('臭宝乐园隐私协议提交失败：' + (error.message || error), {
          details: { action: 'register' },
        });
      }
      const token = normalizeToken(
        typeof data === 'string' ? data : data && (data.tokenValue || data.token),
      );
      if (token) {
        this.token = token;
        await this.saveCache();
      }
      user = await this.getUser();
    }

    if (user.mobile && !user.mobileLogoffStatus) return;
    if (!user.agreeOn) {
      throw ctx.manualRequired('臭宝乐园隐私协议未生效，请在小程序内手动同意后重试', {
        details: { action: 'register' },
      });
    }

    let auth = null;
    try {
      auth = await ctx.yyb.getPhoneAuth({ appId: MINI_APP_ID });
    } catch (error) {
      throw ctx.manualRequired('获取手机号授权失败：' + (error.message || error), {
        details: { action: 'register' },
      });
    }
    const phoneCode = phoneCodeOf(auth);
    if (!phoneCode) {
      throw ctx.manualRequired('未取到手机号授权 code，无法完成臭宝乐园注册', {
        details: { action: 'register' },
      });
    }

    let data;
    try {
      data = await this.request('/wnuser/v1/memberUser/bindPhoneNumber', {
        body: { phoneCode },
      });
    } catch (error) {
      if (error instanceof SessionExpiredError) throw error;
      throw ctx.manualRequired('臭宝乐园手机号绑定失败：' + (error.message || error), {
        details: { action: 'register' },
      });
    }
    const token = normalizeToken(data && (data.tokenValue || data.token));
    if (token) {
      this.token = token;
      await this.saveCache();
    }

    user = await this.getUser();
    if (!isRegistered(user)) {
      throw ctx.manualRequired('手机号绑定后仍未完成注册，请先在小程序内手动登录一次', {
        details: { action: 'register' },
      });
    }
    ctx.log.info('注册/手机号绑定成功');
  }

  async ensureRegistered(user) {
    const current = user || (await this.getUser());
    if (isRegistered(current)) return current;

    const action = this.a.ctx.input && typeof this.a.ctx.input.action === 'string'
      ? this.a.ctx.input.action
      : '';
    if (action === 'register') {
      await this.register();
      const latest = await this.getUser();
      if (isRegistered(latest)) return latest;
    }

    throw this.a.ctx.manualRequired(
      '账号未完成臭宝乐园注册（需要同意协议并授权手机号），请点击一键注册',
      { details: { action: 'register' } },
    );
  }

  async execute() {
    await this.track();
    await this.checkSignNum();

    const user = await this.getUser();
    if (isSignedToday(user.lastSignTime)) {
      return {
        alreadyDone: true,
        message: '今日已签到',
        points: numeric(user.points),
        nickname: firstString(user.nickName),
        gain: 0,
      };
    }

    let gain = null;
    let alreadyDone = false;
    try {
      const data = await this.request('/wnuser/v1/memberUser/daySign');
      gain = numeric(data);
    } catch (error) {
      if (error instanceof ApiError && isAlreadySigned(error.message)) {
        alreadyDone = true;
      } else {
        throw error;
      }
    }

    const latest = await this.getUser();
    return {
      alreadyDone,
      message: alreadyDone
        ? '今日已签到'
        : '签到成功' + (gain === null ? '' : '，获得 ' + gain + ' 嗦粉币'),
      points: numeric(latest.points),
      nickname: firstString(latest.nickName),
      gain,
    };
  }

  async run() {
    let user = null;
    const cached = await this.loadCache();
    if (cached) {
      this.a.ctx.log.info('使用缓存 token');
      try {
        user = await this.getUser();
      } catch (error) {
        if (!(error instanceof SessionExpiredError) && !isTokenMessage(error.message)) throw error;
        this.a.ctx.log.info('缓存 token 失效，重新登录');
        await this.clearCache();
      }
    }

    if (!this.token) await this.login();
    try {
      await this.ensureRegistered(user);
    } catch (error) {
      if (error && (error.manual || error.code === 'manual_required')) throw error;
      if (!(error instanceof SessionExpiredError) && !isTokenMessage(error.message)) throw error;
      this.a.ctx.log.info('登录态失效，重新登录后重试注册检查');
      await this.clearCache();
      await this.login();
      await this.ensureRegistered(await this.getUser());
    }

    try {
      return await this.execute();
    } catch (error) {
      if (error && (error.manual || error.code === 'manual_required')) throw error;
      if (!(error instanceof SessionExpiredError) && !isTokenMessage(error.message)) throw error;
      this.a.ctx.log.info('登录态失效，重新登录后重试一次');
      await this.clearCache();
      await this.login();
      await this.ensureRegistered(await this.getUser());
      return await this.execute();
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new ChoubaoTask(adapter);
    let result;
    try {
      result = await task.run();
    } catch (error) {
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
        rulesText: '臭宝乐园每日签到得嗦粉币，具体以小程序页面为准',
      });
    }

    const metrics = {};
    if (balance !== null) metrics.pointsAfter = balance;
    if (typeof result.gain === 'number' && result.gain > 0) metrics.earned = result.gain;

    return {
      ok: true,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: Object.keys(metrics).length ? metrics : undefined,
      data: {
        balance,
        nickname: result.nickname || undefined,
        gained: result.gain === null ? undefined : result.gain,
      },
    };
  },
  ChoubaoTask,
  __test: {
    isTokenMessage,
    isAlreadySigned,
    isRegistered,
    isSignedToday,
    parseServerTime,
    phoneCodeOf,
    normalizeToken,
  },
};
