'use strict';

/**
 * 海天美味馆小程序每日签到。
 *
 * 迁移自青龙脚本 haitian.js，登录链路与解包 wx7a890ea13f50d7b6 一致：
 *   - 手机号授权加密数据 encryptedData/iv + 新的 wx.login code
 *   - POST /wechat/mini/phoneNew/login?edata=&iv=&code=&uuid=&article_ids=&app_versions=
 *   - access_token 过期用 POST /passport/token { refresh_token } 续期
 *   - GET /members 查会员与积分（consum_point）
 *   - GET /sign/activity/code 取活动，POST /sign/activity/sign 签到
 *   - 浏览任务 POST /members/browsePage、POST /members/commnity/brosing/duration/add
 *
 * 业务成功码：接口返回 code 为 0/200 或缺省；重复签到为 HTTP 500 code=1019。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx7a890ea13f50d7b6';
const PAGE_VERSION = '772';
const API_BASE = 'https://cmallapi.xkmm.cn/buyer-api';
const BASE_API = 'https://cmallapi.xkmm.cn/base-api';
const COMMUNITY_BASE = 'https://cmallwap.xkmm.cn/haday';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_7_15 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.70(0x1800462d) NetType/WIFI Language/zh_CN';

/** 业务或网络错误。 */
class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

/** 登录态失效，需要重新取手机号授权或 refresh_token。 */
class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

/** YYB 没有返回手机号授权加密数据。 */
class PhoneAuthRequiredError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'PhoneAuthRequiredError';
    this.details = details;
  }
}

/** 服务端拒绝手机号登录数据。 */
class LoginRejectedError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'LoginRejectedError';
    this.details = details;
  }
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function isTokenError(message) {
  return /401|403|token|登录|授权|失效|过期|no-show-toast/i.test(String(message || ''));
}

/** 服务端重复签到：HTTP 500 {"code":"1019","message":"今天已经签到过了"}。 */
function isAlreadySigned(message) {
  return /\b1019\b|已签|已经签|签到过|重复|already/i.test(String(message || ''));
}

function maskPhone(phone) {
  return String(phone || '').replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');
}

function formBody(data) {
  return Object.entries(data || {})
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value == null ? '' : value)}`)
    .join('&');
}

class HaitianTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.refreshToken = '';
    this.communityToken = '';
    this.uuid = adapter.ctx.crypto.randomBytes(10, 'hex');
    this.userInfo = {};
  }

  headers(extra = {}, auth = true, isJson = false) {
    const headers = {
      Connection: 'keep-alive',
      envVersion: 'release',
      'Content-Type': isJson ? 'application/json' : 'application/x-www-form-urlencoded',
      uuid: this.uuid,
      'Accept-Encoding': 'gzip,compress,br,deflate',
      'User-Agent': USER_AGENT,
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
      ...extra,
    };
    if (auth) {
      headers.Authorization = this.token;
      if (this.communityToken) headers['X-Haday-Token'] = this.communityToken;
    }
    return headers;
  }

  async request(pathname, options = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    const isJson = Boolean(options.isJson);
    const data = options.data;
    let response;
    try {
      response = await this.a.request({
        method,
        url: (options.base || API_BASE) + pathname,
        headers: this.headers({}, options.auth !== false, isJson),
        query: options.params,
        rawBody: data === undefined ? undefined : isJson ? undefined : formBody(data),
        body: data !== undefined && isJson ? data : undefined,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    let result;
    if (response.data !== undefined) {
      result = response.data;
    } else {
      const text = String(response.text || '').trim();
      result = text ? response.text : '';
    }

    if (response.status === 401 || response.status === 403) {
      throw new SessionExpiredError(
        'HTTP ' + response.status + '：' + (result && result.message ? result.message : String(result).slice(0, 200)),
      );
    }
    if (response.status < 200 || response.status >= 300) {
      throw new ApiError(
        'HTTP ' + response.status + '：' + JSON.stringify(result).slice(0, 300),
        result && result.code,
        response.status,
      );
    }
    const acceptedCodes = ['200', '0', ...(options.acceptedCodes || []).map(String)];
    if (
      result &&
      typeof result === 'object' &&
      result.code &&
      !acceptedCodes.includes(String(result.code))
    ) {
      throw new ApiError(
        String(result.code) + ' ' + (result.message || result.msg || JSON.stringify(result)).slice(0, 300),
        result.code,
        response.status,
      );
    }
    return result;
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (!cached || !cached.accessToken) return false;
    this.token = String(cached.accessToken);
    this.refreshToken = String(cached.refreshToken || '');
    this.communityToken = String(cached.communityToken || '');
    if (cached.uuid) this.uuid = String(cached.uuid);
    if (cached.userInfo && typeof cached.userInfo === 'object') this.userInfo = cached.userInfo;
    return true;
  }

  async saveCache() {
    if (!this.token) return;
    await this.a.cacheSet(
      'auth',
      {
        accessToken: this.token,
        refreshToken: this.refreshToken,
        communityToken: this.communityToken,
        uuid: this.uuid,
        userInfo: this.userInfo,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    this.refreshToken = '';
    this.communityToken = '';
    this.userInfo = {};
    await this.a.cacheDelete('auth');
  }

  async getArticleIds() {
    try {
      const result = await this.request(
        '/pages/REGISTRATION_AGREEMENT,PRIVACY_PROTECTION_CLAUSE/articles/list',
        { base: BASE_API, auth: false },
      );
      const list = Array.isArray(result) ? result : Array.isArray(result && result.data) ? result.data : [];
      return list.map((item) => item && item.article_id).filter(Boolean).join(',');
    } catch (error) {
      this.a.ctx.log.warn('获取协议ID失败，继续登录：' + (error.message || error));
      return '';
    }
  }

  /** 取手机号授权加密数据；这是海天唯一可用的登录方式。 */
  async getPhoneAuthData() {
    let auth;
    try {
      auth = await this.a.ctx.yyb.getPhoneAuth({ appId: MINI_APP_ID });
    } catch (error) {
      throw new PhoneAuthRequiredError('获取手机号授权失败：' + (error.message || error), {
        step: 'getPhoneAuth',
      });
    }
    const raw = auth && auth.raw && typeof auth.raw === 'object' ? auth.raw : {};
    const nested = auth && auth.data && typeof auth.data === 'object' ? auth.data : {};
    const nestedRaw = nested.raw && typeof nested.raw === 'object' ? nested.raw : {};
    const edata =
      auth && (auth.encryptedData || raw.encryptedData || nested.encryptedData || nestedRaw.encryptedData);
    const iv = auth && (auth.iv || raw.iv || nested.iv || nestedRaw.iv);
    if (!edata || !iv) {
      throw new PhoneAuthRequiredError('YYB 未返回手机号授权加密数据，请在小程序内完成手机号快捷登录', {
        step: 'getPhoneAuth',
        resultKeys: auth && typeof auth === 'object' ? Object.keys(auth) : [],
      });
    }
    return { edata: String(edata), iv: String(iv) };
  }

  async loginCommunityToken() {
    if (!this.token) return;
    const result = await this.request('/wx/auth/loginByToken', {
      method: 'POST',
      base: COMMUNITY_BASE,
      auth: false,
      isJson: true,
      data: { access_token: this.token },
    });
    const value = result && typeof result === 'object' && 'data' in result ? result.data : result;
    this.communityToken = typeof value === 'string' ? value : '';
    await this.saveCache();
  }

  async login() {
    const { edata, iv } = await this.getPhoneAuthData();
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const articleIds = await this.getArticleIds();

    let result;
    try {
      result = await this.request('/wechat/mini/phoneNew/login', {
        method: 'POST',
        auth: false,
        acceptedCodes: ['160'],
        params: {
          edata,
          iv,
          code,
          uuid: this.uuid,
          article_ids: articleIds,
          app_versions: '1.0.0',
        },
      });
    } catch (error) {
      if (/E131|登录失败|HTTP 500/i.test(error.message || '')) {
        throw new LoginRejectedError('手机号登录接口拒绝登录数据：' + (error.message || error), {
          step: 'phoneNewLogin',
          status: error.status,
          code: error.code,
        });
      }
      throw error;
    }

    const token = (result && (result.access_token || result.accessToken)) || '';
    if (!result || result.success === false || !token) {
      throw new LoginRejectedError(
        '登录响应未返回 token（success=' + (result && result.success) + '）',
        {
          step: 'phoneNewLogin',
          keys: result && typeof result === 'object' ? Object.keys(result) : [],
        },
      );
    }
    this.token = String(token);
    this.refreshToken = String(result.refresh_token || result.refreshToken || '');
    await this.loginCommunityToken().catch(() => {
      this.a.ctx.log.warn('社区 token 获取失败，继续');
    });
    await this.saveCache();
    this.a.ctx.log.info('手机号授权登录成功');
  }

  async refreshAccessToken() {
    if (!this.refreshToken) return false;
    try {
      const result = await this.request('/passport/token', {
        method: 'POST',
        auth: false,
        data: { refresh_token: this.refreshToken },
      });
      const token = (result && (result.accessToken || result.access_token)) || '';
      if (!token) return false;
      this.token = String(token);
      this.refreshToken = String(result.refreshToken || result.refresh_token || this.refreshToken);
      await this.loginCommunityToken().catch(() => {});
      await this.saveCache();
      this.a.ctx.log.info('access_token 续期成功');
      return this.checkToken();
    } catch (error) {
      this.a.ctx.log.warn('access_token 续期失败：' + (error.message || error));
      return false;
    }
  }

  async checkToken() {
    try {
      await this.request('/members');
      return true;
    } catch (error) {
      return false;
    }
  }

  async ensureSession() {
    const cached = await this.loadCache();
    if (cached) {
      this.a.ctx.log.info('使用缓存 token');
      if (await this.checkToken()) return;
      this.a.ctx.log.info('缓存 token 失效，尝试用 refresh_token 续期');
      if (await this.refreshAccessToken()) return;
      this.a.ctx.log.info('续期失败，重新登录');
      await this.clearCache();
    }
    await this.login();
  }

  async withRelogin(fn) {
    try {
      return await fn();
    } catch (error) {
      if (!(error instanceof SessionExpiredError) && !isTokenError(error.message)) throw error;
      this.a.ctx.log.info('登录态失效，重新登录后重试一次');
      await this.clearCache();
      await this.login();
      return fn();
    }
  }

  async getUserInfo() {
    const result = await this.request('/members');
    if (!result || typeof result !== 'object' || !result.member_id) {
      if (result && isTokenError(JSON.stringify(result))) {
        throw new SessionExpiredError('会员信息查询失败');
      }
      throw new ApiError('会员信息查询失败：' + JSON.stringify(result).slice(0, 300));
    }
    this.userInfo = result;
    await this.saveCache();
    this.a.ctx.log.info(
      '账号[' + result.member_id + '][' + maskPhone(result.mobile) + '] 当前积分[' + result.consum_point + ']',
    );
    return result;
  }

  /** 浏览任务，失败不影响签到。 */
  async browseTasks() {
    try {
      const result = await this.request('/members/browsePage', { method: 'POST', data: {} });
      if (result === '' || (result && (result.code == 200 || result.statusCode == 200))) {
        this.a.ctx.log.info('浏览界面 操作成功');
      } else {
        this.a.ctx.log.info('浏览界面 操作失败：' + JSON.stringify(result).slice(0, 200));
      }
    } catch (error) {
      this.a.ctx.log.warn('浏览界面 操作失败：' + (error.message || error));
    }

    try {
      const result = await this.request('/members/commnity/brosing/duration/add', {
        method: 'POST',
        query: { seconds: 10 },
        data: {},
      });
      if (result === '' || (result && (result.statusCode == 200 || result.code == 200))) {
        this.a.ctx.log.info('浏览社区 操作成功');
      } else {
        this.a.ctx.log.info('浏览社区 操作失败：' + JSON.stringify(result).slice(0, 200));
      }
    } catch (error) {
      this.a.ctx.log.warn('浏览社区 操作失败：' + (error.message || error));
    }
  }

  async getSignActivity() {
    try {
      const result = await this.request('/sign/activity/code', {
        query: { activityCode: '' },
      });
      if (result && result.activity_code) {
        this.a.ctx.log.info('签到活动：' + result.activity_code);
        return String(result.activity_code);
      }
      this.a.ctx.log.warn('未获取到签到活动：' + JSON.stringify(result).slice(0, 200));
    } catch (error) {
      if (error instanceof SessionExpiredError || isTokenError(error.message)) {
        throw new SessionExpiredError(error.message || '登录态失效');
      }
      this.a.ctx.log.warn('获取签到活动失败：' + (error.message || error));
    }
    return '';
  }

  async signIn(activityCode) {
    try {
      const result = await this.request('/sign/activity/sign', {
        method: 'POST',
        isJson: true,
        data: { activity_code: activityCode, fill_date: '' },
      });
      if (result && (result.is_sign === true || result.success === true)) {
        return { ok: true, alreadyDone: false, message: '签到成功' };
      }
      if (isAlreadySigned(JSON.stringify(result))) {
        return { ok: true, alreadyDone: true, message: '今日已签到' };
      }
      return {
        ok: false,
        alreadyDone: false,
        message: '签到失败：' + ((result && (result.message || result.msg)) || JSON.stringify(result).slice(0, 200)),
      };
    } catch (error) {
      const message = String(error.message || error);
      if (isAlreadySigned(message)) {
        return { ok: true, alreadyDone: true, message: '今日已签到' };
      }
      if (error instanceof SessionExpiredError || isTokenError(message)) {
        throw new SessionExpiredError(message);
      }
      return { ok: false, alreadyDone: false, message: '签到失败：' + message };
    }
  }

  async signFlow() {
    const activityCode = await this.getSignActivity();
    if (!activityCode) {
      return { ok: false, alreadyDone: false, message: '未获取到签到活动，可能活动未开始或已结束' };
    }
    return this.signIn(activityCode);
  }

  async run() {
    await this.ensureSession();
    let user = await this.withRelogin(() => this.getUserInfo());
    await this.browseTasks();
    const sign = await this.withRelogin(() => this.signFlow());

    let latest = user;
    try {
      latest = await this.getUserInfo();
    } catch (error) {
      this.a.ctx.log.warn('签到后查询积分失败，使用签到前数据：' + (error.message || error));
    }

    return {
      ...sign,
      points: numeric(latest && latest.consum_point),
      nickname: (latest && (latest.nickname || latest.nick_name)) || '',
      memberId: (latest && latest.member_id) || '',
    };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new HaitianTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof PhoneAuthRequiredError) {
        throw ctx.manualRequired('海天美味馆登录需要微信手机号授权：' + error.message, {
          details: { action: 'register', step: 'phoneAuth', ...error.details },
        });
      }
      if (error instanceof LoginRejectedError) {
        throw ctx.manualRequired(
          '海天手机号登录被服务端拒绝：' + error.message + '。请在小程序内手动完成手机号快捷登录后重试',
          {
            details: {
              action: 'register',
              step: 'phoneNewLogin',
              ...error.details,
            },
          },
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
        rulesText: '海天美味馆每日签到与浏览任务积分，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: points === null ? undefined : { pointsAfter: points },
      data: {
        balance: points,
        nickname: result.nickname || undefined,
        memberId: result.memberId || undefined,
      },
    };
  },
  HaitianTask,
  PhoneAuthRequiredError,
  LoginRejectedError,
  SessionExpiredError,
  __test: { numeric, isTokenError, isAlreadySigned, maskPhone, formBody },
};
