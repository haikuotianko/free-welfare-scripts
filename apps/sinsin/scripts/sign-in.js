'use strict';

/**
 * sinsin（有赞微商城）每日签到。
 *
 * 迁移自青龙脚本 sinsin.js，保留原有赞接口、Extra-Data、KDTSESSIONID 和登录参数：
 *   - POST https://uic.youzan.com/passport/general/auth.json
 *         { appId, code, platformName:'weapp', signature:'Windows' }
 *         -> code==0，data.sessionId / data.accessToken
 *   - GET  /wscump/integral/user_points.json               积分
 *   - GET  /wscump/checkin/show_checkin_page_v2.json       签到活动
 *   - GET  /wscump/checkin/checkinV2.json?checkinId=<id>   签到
 *
 * 公共 query：store_id='' / app_id / kdt_id / access_token。
 * 业务成功码 code=0。
 * 签到提示手机号未授权时，原脚本没有手机号授权/注册流程，抛
 * ctx.manualRequired(..., { details: { action: 'authorize_phone' } })。
 * 一个 Run 只处理 ctx.account。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxdc40acf03fc92e6f';
const KDT_ID = '126240508';
const USER_VERSION = '2.235.5.101';
const PAGE_VERSION = '54';
const API_BASE = 'https://h5.youzan.com';
const UIC_BASE = 'https://uic.youzan.com';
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

/** 登录态失效。 */
class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

/** 需要用户在小程序内完成手机号授权。 */
class PhoneAuthRequiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PhoneAuthRequiredError';
  }
}

/** 截断错误响应，并隐藏 token/session/code 字段。 */
function short(value, max = 200) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (!text) return '';
  const safe = text.replace(
    /"(sessionId|session_id|accessToken|access_token|token|code|openid|mobile|phone)"\s*:\s*"[^"]*"/gi,
    '"$1":"***"',
  );
  return safe.length > max ? `${safe.slice(0, max)}...` : safe;
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function isAuthError(message, code) {
  const numericCode = numeric(code);
  if (numericCode !== null && [-1, 40009, 40010].includes(numericCode)) return true;
  return /登录|token|session|access/i.test(String(message || ''));
}

const isRepeatCheckin = (message) =>
  /已签到|已经签到|重复|今日.*签|参与次数|最大参与次数/.test(String(message || ''));
const isPhoneAuthRequired = (message) =>
  /手机号未授权|mobile.*authorized/i.test(String(message || ''));

class SinsinTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = {};
    this.checkinId = '';
    this.nickname = '';
  }

  get accessToken() {
    return String(this.token.accessToken || this.token.access_token || '');
  }

  get sessionId() {
    return String(this.token.sessionId || this.token.session_id || '');
  }

  buildExtraData() {
    return JSON.stringify({
      is_weapp: 1,
      sid: this.sessionId,
      version: USER_VERSION,
      client: 'weapp',
      bizEnv: 'wsc',
    });
  }

  headers(extra = {}) {
    const headers = {
      'User-Agent': USER_AGENT,
      Referer: `https://servicewechat.com/${MINI_APP_ID}/${PAGE_VERSION}/page-frame.html`,
      'Extra-Data': this.buildExtraData(),
      Accept: 'application/json, text/plain, */*',
    };
    if (this.sessionId) headers.Cookie = `KDTSESSIONID=${this.sessionId}; yz_log_seqb=1`;
    return { ...headers, ...extra };
  }

  buildQuery(query = {}) {
    return {
      store_id: '',
      app_id: MINI_APP_ID,
      kdt_id: KDT_ID,
      access_token: this.accessToken,
      ...query,
    };
  }

  async request(apiPath, options = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    let response;
    try {
      response = await this.a.request({
        method,
        url: API_BASE + '/' + String(apiPath).replace(/^\/+/, ''),
        headers: this.headers(
          method === 'POST' ? { 'Content-Type': 'application/json' } : {},
        ),
        query: this.buildQuery(options.query || {}),
        body: method === 'GET' ? undefined : options.body || {},
        timeoutMs: 15000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    const result = response.data;
    if (response.status !== 200) {
      throw new ApiError(
        `HTTP ${response.status}: ${short(result || response.text)}`,
        result && result.code,
        response.status,
      );
    }
    if (!result || Number(result.code) !== 0) {
      const message = String(
        (result && (result.msg || result.message)) || short(result) || '未知错误',
      );
      const code = result && result.code;
      if (isAuthError(message, code)) throw new SessionExpiredError(message);
      throw new ApiError(message, code, response.status);
    }
    return result.data;
  }

  async loadAuth() {
    const cached = await this.a.cacheGet('auth', null);
    if (cached && (cached.sessionId || cached.accessToken)) {
      this.token = cached;
      this.nickname = String(cached.nickName || cached.nickname || '');
      return true;
    }
    return false;
  }

  async saveAuth() {
    if (!this.sessionId) return;
    await this.a.cacheSet(
      'auth',
      {
        accessToken: this.accessToken,
        sessionId: this.sessionId,
        nickName: this.nickname,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearAuth() {
    this.token = {};
    await this.a.cacheDelete('auth');
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        url: UIC_BASE + '/passport/general/auth.json',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': USER_AGENT,
          Referer: `https://servicewechat.com/${MINI_APP_ID}/${PAGE_VERSION}/page-frame.html`,
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: {
          appId: MINI_APP_ID,
          code,
          platformName: 'weapp',
          signature: 'Windows',
        },
        timeoutMs: 15000,
      });
    } catch (error) {
      throw new ApiError('UIC 登录请求失败：' + (error.message || error), error.code, error.status);
    }

    const payload = response.data && typeof response.data === 'object' ? response.data : {};
    const data = payload.data && typeof payload.data === 'object' ? payload.data : {};
    if (response.status !== 200 || Number(payload.code) !== 0 || !data.sessionId) {
      const message = payload.msg || payload.message || '';
      throw new ApiError(
        'UIC 登录失败：HTTP ' +
          response.status +
          ' code=' +
          (payload.code === undefined ? 'unknown' : payload.code) +
          (message ? ' ' + message : ''),
        payload.code,
        response.status,
      );
    }

    this.token = {
      accessToken: data.accessToken || data.access_token || '',
      sessionId: data.sessionId || data.session_id || '',
      nickName: data.nickName || data.nickname || '',
    };
    this.nickname = String(this.token.nickName || '');
    await this.saveAuth();
    this.a.ctx.log.info(
      '登录成功' +
        (this.nickname ? '：' + this.nickname : '') +
        (data.mobile ? ' ' + String(data.mobile).replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2') : ''),
    );
  }

  async getPoints(label = '积分') {
    const data = await this.request('wscump/integral/user_points.json');
    const balance = numeric(
      data && (data.current_points ?? data.real_points ?? data.total_points),
    );
    this.a.ctx.log.info(
      `${label}: ${balance === null ? '未知' : balance}积分`,
    );
    return balance;
  }

  async getCheckinInfo() {
    const data = await this.request('wscump/checkin/show_checkin_page_v2.json');
    this.checkinId = String(
      (data && (data.checkinId || data.checkin_id)) || '',
    );
    this.a.ctx.log.info(
      '签到活动：checkinId=' +
        (this.checkinId || '未获取') +
        ' isShow=' +
        (data && data.isShow) +
        ' showPage=' +
        (data && data.showPage),
    );
    return data;
  }

  async doCheckin() {
    if (!this.checkinId) {
      return {
        ok: false,
        skipped: true,
        message: '未获取到签到活动（checkinId 为空），跳过签到',
      };
    }

    try {
      const data = await this.request('wscump/checkin/checkinV2.json', {
        query: { checkinId: this.checkinId },
      });
      const award = ((data && data.list) || [])
        .map((item) => item && item.infos && (item.infos.title || item.infos.desc))
        .filter(Boolean)
        .join(', ');
      return {
        ok: true,
        alreadyDone: false,
        message:
          '签到成功' +
          (data && data.desc ? '：' + data.desc : '') +
          (award ? ' ' + award : ''),
      };
    } catch (error) {
      const message = String((error && error.message) || error);
      if (isRepeatCheckin(message)) {
        return { ok: true, alreadyDone: true, message: '今日已签到' };
      }
      if (isPhoneAuthRequired(message)) throw new PhoneAuthRequiredError(message);
      if (error instanceof SessionExpiredError || isAuthError(message, error.code)) {
        throw new SessionExpiredError(message);
      }
      this.a.ctx.log.warn('签到失败：' + message);
      return {
        ok: false,
        alreadyDone: false,
        message: '签到失败：' + message,
        details: { code: error.code },
      };
    }
  }

  async execute() {
    const pointsBefore = await this.getPoints('签到前');
    await this.getCheckinInfo();
    const result = await this.doCheckin();

    let pointsAfter = null;
    try {
      pointsAfter = await this.getPoints('签到后');
    } catch (error) {
      if (error instanceof SessionExpiredError) throw error;
      this.a.ctx.log.warn('签到后查询积分失败：' + (error.message || error));
    }

    return {
      ...result,
      points: pointsAfter === null ? pointsBefore : pointsAfter,
      pointsBefore,
      pointsAfter,
    };
  }

  async run() {
    const cached = await this.loadAuth();
    if (cached) {
      this.a.ctx.log.info('使用缓存 session');
      try {
        await this.getPoints('缓存校验');
      } catch (error) {
        this.a.ctx.log.info('缓存 session 失效，重新 code 登录');
        await this.clearAuth();
      }
    }

    if (!this.sessionId) await this.login();

    try {
      return await this.execute();
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) throw error;
      this.a.ctx.log.info('登录态失效，重新登录后重试一次');
      await this.clearAuth();
      await this.login();
      return this.execute();
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new SinsinTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof PhoneAuthRequiredError) {
        throw ctx.manualRequired(
          '签到需要手机号授权，请先在小程序内完成手机号授权：' + error.message,
          { details: { action: 'authorize_phone' } },
        );
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'session 已过期'));
      }
      throw error;
    }

    const balance = typeof result.points === 'number' ? result.points : null;
    if (balance !== null) {
      await ctx.points.sync({
        balance,
        estimated: false,
        rulesText: 'sinsin（有赞）每日签到积分，具体以小程序页面为准',
      });
    }

    const earned =
      typeof result.pointsBefore === 'number' &&
      typeof result.pointsAfter === 'number' &&
      result.pointsAfter > result.pointsBefore
        ? result.pointsAfter - result.pointsBefore
        : undefined;

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics:
        balance === null && earned === undefined
          ? undefined
          : {
              pointsAfter: balance === null ? undefined : balance,
              earned,
            },
      details: result.details,
      data: {
        balance,
        checkinId: task.checkinId || null,
        nickname: task.nickname || null,
      },
    };
  },
  SinsinTask,
  __test: {
    numeric,
    isAuthError,
    isRepeatCheckin,
    isPhoneAuthRequired,
  },
};
