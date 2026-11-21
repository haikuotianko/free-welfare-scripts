'use strict';

/**
 * 善羿科技小程序每日签到。
 *
 * 迁移自青龙脚本 shanyi.js，保留原接口与请求头：
 *   - POST /user/login_wx  { code, device_id, invite_code:'', nickname:'', avatar:'' }
 *        无鉴权；code 缺省 / 200 / 0 视为成功，data.token 为业务 token
 *   - GET  /user/profile   请求头 X-Token
 *   - POST /sign/checkin   请求头 X-Token，空 JSON body
 *
 * device_id 由账号 YYB ref 稳定派生（等价于原脚本按 openid 派生），避免每次运行像新设备。
 * 未注册会员时抛 ctx.manualRequired(..., { details: { action: 'register' } })。
 * 一个 Run 只处理 ctx.account。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxc59eee06736849e8';
const API_BASE = 'https://net.todaypayforyou.fun/YSKJ/api';
const PAGE_VERSION = '0';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Linux; Android 12; M2012K11AC Build/SKQ1.220303.001; wv) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/134.0.6998.136 ' +
  'Mobile Safari/537.36 MicroMessenger/8.0.48.2580(0x28003036) MiniProgramEnv/android';

const EP_LOGIN = '/user/login_wx';
const EP_SIGN = '/sign/checkin';
const EP_USER = '/user/profile';

// 原脚本从会员资料里展示这些积分字段；只看积分语义明确的键，不用 balance/coin/amount（可能是余额）。
const POINT_KEYS = ['integral', 'points', 'point', 'score', 'credits'];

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

/** 微信号还没在善羿科技注册会员。 */
class NotRegisteredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NotRegisteredError';
  }
}

function short(value, max = 200) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (!text) return '';
  const safe = text.replace(
    /"(token|accessToken|access_token|jwt|code|openid|mobile|phone)"\s*:\s*"[^"]*"/gi,
    '"$1":"***"',
  );
  return safe.length > max ? `${safe.slice(0, max)}...` : safe;
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** 原脚本的登录成功判定：code 缺省、200 或 0。 */
function isOk(res) {
  return (
    !res ||
    res.code === undefined ||
    Number(res.code) === 200 ||
    Number(res.code) === 0
  );
}

function messageOf(res) {
  if (!res) return '';
  return String(res.msg || res.message || short(res));
}

/** 每天跑一次，「已签到」必须当成成功而不是失败。 */
const isAlreadyDone = (text) => /已签|已经签|签到过|重复|已完成|already/i.test(String(text || ''));
const isAuthError = (text) =>
  /登录|token|未授权|未登录|失效|过期|重新|401/i.test(String(text || ''));
/** 账号态：微信号还没在该平台注册/绑定。 */
const isNotRegistered = (text) =>
  /未注册|未绑定|请先注册|请先绑定|not regist/i.test(String(text || ''));

/** 从会员资料里取积分余额；取不到返回 null。 */
function pointsOfProfile(profile) {
  if (!profile || typeof profile !== 'object') return null;
  for (const key of POINT_KEYS) {
    const balance = numeric(profile[key]);
    if (balance !== null) return balance;
  }
  return null;
}

/** 会员资料摘要，日志不输出手机号等敏感信息。 */
function profileSummary(profile) {
  const source = profile && typeof profile === 'object' ? profile : {};
  const bits = [];
  for (const key of ['nickname', 'nickName', 'name', 'memberId']) {
    const value = source[key];
    if (value !== undefined && value !== null && value !== '') bits.push(`${key}=${value}`);
  }
  const points = pointsOfProfile(source);
  if (points !== null) bits.push(`points=${points}`);
  return bits.join(' ') || '会员资料已读取';
}

class ShanyiTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.profile = null;
    // 原脚本按 openid 稳定派生；平台优先用账号 YYB ref，缺失时退回账号 ID。
    const ref = String(
      (adapter.account && adapter.account.ref) ||
        (adapter.ctx.account && adapter.ctx.account.id) ||
        '',
    );
    this.deviceId = 'd_' + adapter.ctx.crypto.md5(ref).slice(0, 16);
  }

  headers() {
    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
      Referer: `https://servicewechat.com/${MINI_APP_ID}/${PAGE_VERSION}/page-frame.html`,
      Accept: 'application/json, text/plain, */*',
      xweb_xhr: '1',
    };
    if (this.token) headers['X-Token'] = this.token;
    return headers;
  }

  async request(apiPath, options = {}) {
    const method = String(options.method || 'POST').toUpperCase();
    const withAuth = options.auth !== false;
    const headers = this.headers();
    if (!withAuth) delete headers['X-Token'];

    let response;
    try {
      response = await this.a.request({
        method,
        url: API_BASE + apiPath,
        headers,
        body: method === 'GET' ? undefined : options.body || {},
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    const result = response.data;
    if (response.status < 200 || response.status >= 300) {
      // 业务结论常常在 4xx/5xx 的 JSON 体里（"今日已签到" 见过 400 也见过 500），
      // 有 JSON 体就交给下游按业务码判断，别在这一层抛掉。
      if (result && typeof result === 'object') return result;
      throw new ApiError(
        `${apiPath} HTTP ${response.status}: ${short(result || response.text)}`,
        undefined,
        response.status,
      );
    }
    return result;
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const res = await this.request(EP_LOGIN, {
      method: 'POST',
      auth: false,
      body: {
        code,
        device_id: this.deviceId,
        invite_code: '',
        nickname: '',
        avatar: '',
      },
    });

    if (!isOk(res)) {
      const message = messageOf(res);
      if (isNotRegistered(message)) throw new NotRegisteredError(message);
      throw new ApiError('登录失败：' + (message || '未知错误'), res && res.code);
    }

    const token = String((res && res.data && res.data.token) || '');
    if (!token) {
      throw new ApiError('登录未返回 token（code=' + (res && res.code) + '）', res && res.code);
    }
    this.token = token;
    await this.saveAuth();
    this.a.ctx.log.info('登录成功');
  }

  async loadAuth() {
    const cached = await this.a.cacheGet('auth', null);
    if (cached && cached.token) {
      this.token = String(cached.token);
      return true;
    }
    return false;
  }

  async saveAuth() {
    if (!this.token) return;
    await this.a.cacheSet(
      'auth',
      { token: this.token, updatedAt: new Date().toISOString() },
      CACHE_TTL_SECONDS,
    );
  }

  async clearAuth() {
    this.token = '';
    await this.a.cacheDelete('auth');
  }

  async ensureLogin() {
    const cached = await this.loadAuth();
    if (cached) {
      let valid = false;
      try {
        valid = Boolean(await this.queryUser(false));
      } catch (error) {
        this.a.ctx.log.warn('缓存 token 校验失败：' + (error.message || error));
      }
      if (valid) {
        this.a.ctx.log.info('使用缓存 token');
        return;
      }
      this.a.ctx.log.info('缓存 token 失效，重新登录');
      await this.clearAuth();
    }
    await this.login();
  }

  /**
   * 读取会员资料。响应可能没有 data/body 包装，保持原脚本的回退顺序。
   * @returns {Promise<object|null>} 资料对象；业务失败返回 null
   */
  async queryUser(needLog = true) {
    const res = await this.request(EP_USER, { method: 'GET' });
    if (!res || typeof res !== 'object' || !isOk(res)) {
      if (needLog) this.a.ctx.log.warn('读取资料失败：' + (messageOf(res) || '未知错误'));
      return null;
    }
    const data = res.data || res.datas || res.body || res;
    this.profile = data && typeof data === 'object' ? data : {};
    if (needLog) this.a.ctx.log.info('会员：' + profileSummary(this.profile));
    return this.profile;
  }

  async sign(retry = true) {
    const res = await this.request(EP_SIGN, { method: 'POST', body: {} });
    if (isOk(res)) return { ok: true, alreadyDone: false, message: '签到成功' };

    const message = messageOf(res);
    if (isAlreadyDone(message)) {
      return { ok: true, alreadyDone: true, message: `今日已签到（${message}）` };
    }
    if (isNotRegistered(message)) throw new NotRegisteredError(message);
    if (retry && isAuthError(message)) {
      this.a.ctx.log.info('会话失效，重新登录后重试');
      await this.clearAuth();
      await this.login();
      return this.sign(false);
    }
    if (isAuthError(message)) throw new SessionExpiredError(message);

    return {
      ok: false,
      message: '签到失败：' + (message || '未知错误'),
      details: { code: res && res.code, msg: message },
    };
  }

  async run() {
    await this.ensureLogin();

    const before = await this.queryUser(true);
    const pointsBefore = pointsOfProfile(before);

    const result = await this.sign();

    let pointsAfter = null;
    try {
      pointsAfter = pointsOfProfile(await this.queryUser(false));
    } catch (error) {
      this.a.ctx.log.warn('签到后读取资料失败：' + (error.message || error));
    }

    return {
      ...result,
      points: pointsAfter === null ? pointsBefore : pointsAfter,
    };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new ShanyiTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof NotRegisteredError) {
        throw ctx.manualRequired(
          '该微信号还没在善羿科技注册会员，请先在小程序里注册一次：' + error.message,
          { details: { action: 'register' } },
        );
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
        rulesText: '善羿科技签到/会员积分，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: balance === null ? undefined : { pointsAfter: balance },
      details: result.details,
      data: { balance },
    };
  },
  ShanyiTask,
  __test: {
    numeric,
    isOk,
    isAlreadyDone,
    isAuthError,
    isNotRegistered,
    pointsOfProfile,
  },
};
