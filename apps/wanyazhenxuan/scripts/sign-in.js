'use strict';

/**
 * 丸丫甄选（有赞微商城）每日签到。
 *
 * 迁移自青龙脚本 wanyazhenxuan.js：
 *   - POST /wscshop/weapp/authorize.json {appId, clientBiz:"weapp_wsc", code}
 *        -> code==0，data.accessToken / access_token、sessionId、kdtId
 *   - GET  /wscump/checkin/show_checkin_page_v2.json -> checkinId / isShow
 *   - GET  /wscump/checkin/checkinV2.json?checkinId=<id>
 *   - GET  /wscump/integral/user_points.json -> current_points / real_points
 *   - 公共 query：app_id / kdt_id / access_token；公共头 Extra-Data 保持不变
 *
 * 原脚本没有签到活动 id 的兜底值：拿不到 checkinId 时不会猜活动 id。
 * 该小程序没有注册接口；签到提示手机号未授权/未注册会员时转人工注册。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx35322299c6492f6e';
const CLIENT_BIZ = 'weapp_wsc';
const KDT_ID = '100939936';
const USER_VERSION = '2.219.11.101';
const PAGE_VERSION = '0';
const API_BASE = 'https://h5.youzan.com';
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

/** 需要在小程序里授权手机号/注册会员。 */
class RegisterRequiredError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RegisterRequiredError';
    this.details = details || { action: 'register' };
  }
}

function short(value, max = 200) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

function maskPhone(phone) {
  return String(phone || '').replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');
}

function pickToken(data) {
  return (data && (data.accessToken || data.access_token)) || '';
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function headerValue(headers, name) {
  if (!headers) return '';
  const target = String(name).toLowerCase();
  for (const key of Object.keys(headers)) {
    if (String(key).toLowerCase() === target) return headers[key];
  }
  return '';
}

/** 有赞可能把多条 Set-Cookie 合并在一个头里。 */
function parseSetCookie(raw) {
  const values = Array.isArray(raw) ? raw : [String(raw || '')];
  return values
    .flatMap((value) => String(value).split(/,(?=\s*[^;,]+=)/))
    .map((part) => part.split(';')[0].trim())
    .filter(Boolean)
    .join('; ');
}

function isTokenError(message) {
  return /access_token|token|登录|invalid session|session/i.test(String(message || ''));
}

function isRepeatCheckin(message) {
  return /已达最大参与次数|已签到|重复签到|今日已参与|已经签到|已参与/.test(String(message || ''));
}

function isRegisterRequired(message) {
  return /手机号未授权|未授权手机|请先授权|未注册|未绑定|请先注册|请先绑定|绑定手机/.test(
    String(message || ''),
  );
}

class WanyazhenxuanTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.sessionId = '';
    this.cookie = '';
    this.kdtId = KDT_ID;
    this.userInfo = {};
    this.checkinId = '';
    this.isShow = false;
    this.signedBefore = false;
  }

  getHeaders(extra = {}) {
    const headers = {
      'User-Agent': USER_AGENT,
      Referer: `https://servicewechat.com/${MINI_APP_ID}/${PAGE_VERSION}/page-frame.html`,
      Accept: '*/*',
      'Extra-Data': JSON.stringify({
        sid: this.sessionId || '',
        version: USER_VERSION,
        clientType: 'weapp-miniprogram',
        client: 'weapp',
        bizEnv: 'wsc',
      }),
      ...extra,
    };
    if (this.cookie) headers.Cookie = this.cookie;
    return headers;
  }

  getBaseParams(params = {}) {
    return {
      app_id: MINI_APP_ID,
      kdt_id: this.kdtId,
      access_token: this.token,
      ...params,
    };
  }

  async request(options = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    const query = options.skipToken ? options.params || {} : this.getBaseParams(options.params || {});

    let response;
    try {
      response = await this.a.request({
        method,
        baseURL: API_BASE,
        path: options.path.startsWith('/') ? options.path : `/${options.path}`,
        headers: this.getHeaders(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
        query,
        body: method === 'GET' ? undefined : options.data || {},
        timeoutMs: 15000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    const setCookie = headerValue(response.headers, 'set-cookie');
    if (setCookie) this.cookie = parseSetCookie(setCookie);

    const result =
      response.data && typeof response.data === 'object' ? response.data : {};
    if (response.status !== 200) {
      throw new ApiError(
        'HTTP ' + response.status + '：' + short(result.__raw || result || response.text),
        result.code,
        response.status,
      );
    }
    if (Number(result.code) !== 0) {
      const message = result.msg || result.message || short(result);
      if (!options.skipToken && isTokenError(message)) throw new SessionExpiredError(message);
      throw new ApiError(message, result.code, response.status);
    }
    return result.data;
  }

  applyToken(data = {}) {
    this.token = pickToken(data);
    this.sessionId = String(data.sessionId || data.session_id || '');
    this.kdtId = String(data.kdtId || data.kdt_id || KDT_ID);
    // 登录响应本身不带 cookie 字段时，保留 request() 从 Set-Cookie 抓到的值。
    if (data.cookie) this.cookie = String(data.cookie);
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (!cached || !cached.accessToken) return false;
    this.applyToken(cached);
    this.userInfo = {
      nick_name: cached.nickName || '',
      mobile: cached.mobile || '',
    };
    return true;
  }

  async saveCache() {
    if (!this.token) return;
    await this.a.cacheSet(
      'auth',
      {
        accessToken: this.token,
        sessionId: this.sessionId,
        kdtId: this.kdtId,
        cookie: this.cookie,
        mobile: this.userInfo.mobile || '',
        nickName: this.userInfo.nick_name || this.userInfo.nickName || '',
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    this.sessionId = '';
    this.cookie = '';
    await this.a.cacheDelete('auth');
  }

  /** smallcat 偶发取码失败：刷新会话后重试，最多 4 次（保留原脚本行为）。 */
  async getCode() {
    let lastMessage = '';
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (attempt) {
        try {
          await this.a.ctx.yyb.refreshAccount();
        } catch (error) {
          this.a.ctx.log.warn('刷新微信会话失败：' + (error.message || error));
        }
        await this.a.sleep(3000);
      }
      try {
        return await this.a.getCode({ appId: MINI_APP_ID });
      } catch (error) {
        lastMessage = String((error && error.message) || error);
      }
    }
    throw new ApiError('获取 code 失败(已重试)：' + lastMessage);
  }

  async login() {
    const code = await this.getCode();
    let payload;
    try {
      payload = await this.request({
        method: 'POST',
        path: '/wscshop/weapp/authorize.json',
        skipToken: true,
        data: {
          appId: MINI_APP_ID,
          clientBiz: CLIENT_BIZ,
          code,
        },
      });
    } catch (error) {
      if (isRegisterRequired(error.message)) throw new RegisterRequiredError(error.message);
      throw error;
    }
    const data = payload && typeof payload === 'object' ? payload : {};
    this.applyToken(data);
    this.userInfo = data;
    if (!this.token) throw new ApiError('登录响应未包含 accessToken：' + short(payload));
    await this.saveCache();
    this.a.ctx.log.info(
      '登录成功：' +
        (this.userInfo.nick_name || this.userInfo.nickName || '') +
        (this.userInfo.mobile ? ' ' + maskPhone(this.userInfo.mobile) : ''),
    );
  }

  async checkToken() {
    try {
      await this.request({ path: '/wscump/integral/user_points.json' });
      return true;
    } catch (error) {
      return false;
    }
  }

  async showCheckinPage() {
    const data = await this.request({ path: '/wscump/checkin/show_checkin_page_v2.json' });
    this.checkinId = String((data && data.checkinId) || '');
    this.isShow = Boolean(data && data.isShow);
    // 幂等预检：仅当服务端明确给出「今日已签」标记时才跳过提交。
    this.signedBefore =
      (data && data.todayCheckin === true) ||
      (data && data.isCheckin === true) ||
      (data && data.hasCheckinToday === true);
    this.a.ctx.log.info(
      `签到活动：checkinId=${this.checkinId || '未获取'} isShow=${this.isShow}` +
        (this.signedBefore ? ' 今日已签' : ''),
    );
  }

  async doCheckin() {
    if (!this.checkinId) {
      return { ok: false, alreadyDone: false, message: '未获取到 checkinId，签到未执行' };
    }
    if (this.signedBefore) {
      return { ok: true, alreadyDone: true, message: '今日已签到' };
    }

    try {
      const data = await this.request({
        path: '/wscump/checkin/checkinV2.json',
        params: { checkinId: this.checkinId },
      });
      const awards = ((data && data.list) || [])
        .map((item) => (item && item.infos && item.infos.title) || (item && item.title))
        .filter(Boolean)
        .join(', ');
      return {
        ok: true,
        alreadyDone: false,
        message:
          '签到成功' +
          (data && data.desc ? `：${data.desc}` : '') +
          (awards ? ` ${awards}` : ''),
      };
    } catch (error) {
      const message = String((error && error.message) || error);
      if (isRepeatCheckin(message)) {
        return { ok: true, alreadyDone: true, message: `今日已签到（${message}）` };
      }
      if (isRegisterRequired(message)) throw new RegisterRequiredError(message);
      if (error instanceof SessionExpiredError) throw error;
      return { ok: false, alreadyDone: false, message: '签到失败：' + message };
    }
  }

  async getPoints() {
    try {
      const data = await this.request({ path: '/wscump/integral/user_points.json' });
      const balance = numeric(data && (data.current_points ?? data.real_points));
      if (balance !== null) this.a.ctx.log.info('当前积分：' + balance);
      return balance;
    } catch (error) {
      if (error instanceof SessionExpiredError) throw error;
      this.a.ctx.log.warn('查询积分失败：' + (error.message || error));
      return null;
    }
  }

  async doTask() {
    let pageError = null;
    try {
      await this.showCheckinPage();
    } catch (error) {
      if (error instanceof SessionExpiredError) throw error;
      if (isRegisterRequired(error.message)) throw new RegisterRequiredError(error.message);
      pageError = error;
      this.a.ctx.log.warn('获取签到活动失败：' + (error.message || error));
    }

    const result = pageError
      ? { ok: false, alreadyDone: false, message: '获取签到活动失败：' + pageError.message }
      : await this.doCheckin();
    const points = await this.getPoints();
    return { ...result, points };
  }

  async execute(options = {}) {
    if (!options.sessionReady) {
      const cached = await this.loadCache();
      if (cached) {
        this.a.ctx.log.info('使用缓存 token');
        if (!(await this.checkToken())) {
          this.a.ctx.log.info('缓存 token 失效，重新登录');
          await this.clearCache();
        }
      }
      if (!this.token) await this.login();
    }
    return this.doTask();
  }

  async run() {
    try {
      return await this.execute();
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) throw error;
      this.a.ctx.log.info('登录态失效，重新登录后重试一次');
      await this.clearCache();
      await this.login();
      return this.execute({ sessionReady: true });
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new WanyazhenxuanTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired(
          '丸丫甄选签到需要先在小程序授权手机号/注册会员：' + error.message,
          { details: error.details || { action: 'register' } },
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
        rulesText: '丸丫甄选每日签到积分，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: balance === null ? undefined : { pointsAfter: balance },
      data: {
        balance,
        checkinId: task.checkinId || null,
        nickname: task.userInfo.nick_name || task.userInfo.nickName || null,
      },
    };
  },
  WanyazhenxuanTask,
  __test: {
    pickToken,
    numeric,
    parseSetCookie,
    isTokenError,
    isRepeatCheckin,
    isRegisterRequired,
  },
};
