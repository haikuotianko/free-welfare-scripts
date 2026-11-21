'use strict';

/**
 * iQOO 社区小程序每日签到。
 *
 * 迁移自青龙脚本 iqoo.js，签名/请求头以解包 app-service.js#IQOORequest 为准：
 *   - 登录：POST /api/v3/users/vivo/mini，body { code, encryptedData, iv, from: 46 }
 *   - 用户：GET  /api/v3/user?userId=
 *   - 抽奖：GET  /api/v3/today.draw.count、POST /api/v3/luck.draw
 *   - 签到：POST /api/v3/sign，body { from: "group" }
 *   - SIGN：HMAC-SHA256(base64)，原文 method&/api/path&排序后的query&body&appid=1002&timestamp=
 *
 * 原脚本的 encryptedData/iv 来自 wx_server /wx/getuserinfo；平台侧只有
 * ctx.yyb.getPhoneAuth()。若服务端不接受手机号授权密文，需要手动在小程序登录。
 * 原脚本的点赞/分享/浏览/评论任务未移植（评论会发公开内容）。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxcf4266fbc9463132';
const PAGE_VERSION = '263';
const API_BASE = 'https://bbs-api.iqoo.com/api/';
const SIGN_SECRET = '2618194b0ebb620055e19cf9811d3c13';
const CACHE_TTL_SECONDS = 7 * 86400;
const VISITOR_TTL_SECONDS = 365 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36 ' +
  'MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI MiniProgramEnv/Windows ' +
  'WindowsWechat/WMPF WindowsWechat(0x63090a13) UnifiedPCWindowsWechat(0xf254173b) XWEB/19027';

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

/** 需要人工登录/注册。 */
class RegisterRequiredError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RegisterRequiredError';
    this.details = details || {};
  }
}

/** 判断是否为 token 失效。 */
function isTokenError(error) {
  const code = String((error && error.code) || '');
  const message = String((error && error.message) || '');
  if (['-4011', '401', '403'].includes(code)) return true;
  return /-4011|401|403|token|登录|授权|请先登录|跳转到登录页|访客没有权限/i.test(message);
}

/** 取数字，失败返回 null。 */
function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** 与小程序 V() 一致的 query 编码。 */
function encodeValue(value) {
  return encodeURIComponent(String(value))
    .replace(/!/g, '%21')
    .replace(/'/g, '%27')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/\*/g, '%2A');
}

function encodeQuery(data) {
  return Object.keys(data || {})
    .sort()
    .filter((key) => data[key] !== undefined && data[key] !== null)
    .map((key) => encodeValue(key) + '=' + encodeValue(data[key]))
    .join('&');
}

class IqooTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.refreshToken = '';
    this.userId = '';
    this.userInfo = {};
    this.visitor = '';
  }

  /** X-Visitor 是设备指纹哈希；平台侧用稳定的随机 32 位 hex 代替并缓存。 */
  async initVisitor() {
    if (this.visitor) return;
    const cached = await this.a.cacheGet('visitor', null);
    if (cached && typeof cached === 'string' && cached.length >= 16) {
      this.visitor = cached;
      return;
    }
    this.visitor = this.a.ctx.crypto.randomBytes(16, 'hex');
    await this.a.cacheSet('visitor', this.visitor, VISITOR_TTL_SECONDS);
  }

  getSign(method, apiPath, data) {
    const upperMethod = String(method || 'POST').toUpperCase();
    const timestamp = Math.floor(Date.now() / 1000);
    const query = upperMethod === 'GET' ? encodeQuery(data) : '';
    const body = upperMethod === 'GET' ? '' : JSON.stringify(data || {});
    const raw =
      upperMethod +
      '&/api/' +
      apiPath +
      '&' +
      query +
      '&' +
      body +
      '&appid=1002&timestamp=' +
      timestamp;
    const signature = this.a.ctx.crypto.hmac('sha256', SIGN_SECRET, raw, 'base64');
    return 'IQOO-HMAC-SHA256 appid=1002,timestamp=' + timestamp + ',signature=' + signature;
  }

  headers(method, apiPath, data) {
    return {
      Authorization: this.token ? 'Bearer ' + this.token : 'Bearer ',
      'X-Visitor': this.visitor,
      'X-Platform': 'mini',
      SIGN: this.getSign(method, apiPath, data),
      'Content-Nonce': '',
      'User-Agent': USER_AGENT,
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
    };
  }

  async request(apiPath, data = {}, options = {}) {
    const method = String(options.method || 'POST').toUpperCase();
    await this.initVisitor();
    const query = method === 'GET' ? encodeQuery(data) : '';
    const url = API_BASE + apiPath + (query ? '?' + query : '');

    let response;
    try {
      response = await this.a.request({
        method,
        url,
        headers: this.headers(method, apiPath, data),
        body: method === 'GET' ? undefined : data,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    const result = response.data || {};
    if (response.status !== 200) {
      throw new ApiError(
        'HTTP ' + response.status + '：' + JSON.stringify(result).slice(0, 200),
        result.Code,
        response.status,
      );
    }
    if (Number(result.Code) !== 0) {
      const error = new ApiError(
        (result.Message || '请求失败') + (result.Code === undefined ? '' : '（' + result.Code + '）'),
        result.Code,
        response.status,
      );
      if (isTokenError(error)) throw new SessionExpiredError(error.message);
      throw error;
    }
    return result;
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (!cached || !cached.accessToken) return false;
    this.token = String(cached.accessToken);
    this.refreshToken = String(cached.refreshToken || '');
    this.userId = String(cached.userId || '');
    this.userInfo = cached.userInfo || {};
    this.visitor = String(cached.visitor || '');
    return true;
  }

  async saveCache() {
    if (!this.token) return;
    await this.a.cacheSet(
      'auth',
      {
        accessToken: this.token,
        refreshToken: this.refreshToken,
        userId: this.userId,
        userInfo: this.userInfo,
        visitor: this.visitor,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    this.refreshToken = '';
    this.userId = '';
    this.userInfo = {};
    await this.a.cacheDelete('auth');
  }

  async login() {
    // 新版小程序登录按钮拿的是微信用户资料密文（wx.getUserInfo），不是手机号密文。
    // 青龙从 wx_server /wx/getuserinfo 取；平台用 YYB operateWxData(webapi_getuserinfo)。
    let encryptedData = '';
    let iv = '';
    try {
      const blob = await this.a.ctx.yyb.operateWxData({
        app_id: MINI_APP_ID,
        payload: {
          api_name: 'webapi_getuserinfo',
          data: {},
          env: 1,
          with_credentials: true,
        },
      });
      const profile = blob && typeof blob === 'object' ? blob.data?.result ?? blob.result : null;
      if (profile && profile.encryptedData && profile.iv) {
        encryptedData = String(profile.encryptedData);
        iv = String(profile.iv);
      }
    } catch (error) {
      this.a.ctx.log.warn('获取微信用户资料密文失败：' + (error.message || error));
    }

    if (!encryptedData || !iv) {
      // 兼容旧账号：部分版本接受手机号授权密文。
      let phoneAuth = null;
      try {
        phoneAuth = await this.a.ctx.yyb.getPhoneAuth({ appId: MINI_APP_ID });
      } catch (error) {
        throw new RegisterRequiredError(
          '获取用户授权数据失败：' + (error && error.message ? error.message : String(error)),
          { step: 'getPhoneAuth' },
        );
      }
      encryptedData = phoneAuth && String(phoneAuth.encryptedData || '');
      iv = phoneAuth && String(phoneAuth.iv || '');
    }

    if (!encryptedData || !iv) {
      throw new RegisterRequiredError('登录需要 encryptedData/iv，YYB 未返回用户授权数据', {
        step: 'getPhoneAuth',
      });
    }

    const code = await this.a.getCode({ appId: MINI_APP_ID });
    let result;
    try {
      result = await this.request('v3/users/vivo/mini', {
        code,
        encryptedData,
        iv,
        from: 46,
      });
    } catch (error) {
      if (error instanceof SessionExpiredError) throw error;
      const message = String((error && error.message) || '');
      if (/请求失败|HTTP 5\d\d|当前访问人数过多|超时|timeout/i.test(message)) throw error;
      throw new RegisterRequiredError('iQOO 登录失败：' + message, {
        step: 'login',
        code: error && error.code,
      });
    }

    const data = result.Data || {};
    this.token = String(data.accessToken || data.token || '');
    this.refreshToken = String(data.refreshToken || '');
    this.userId = String(data.userId || data.uid || '');
    this.userInfo = data.user || data;
    if (!this.token) throw new RegisterRequiredError('登录响应未返回 token', { step: 'login' });

    await this.saveCache();
    const name = this.userInfo.nickname || this.userInfo.username || this.userId;
    this.a.ctx.log.info('登录成功：' + String(name || '-').slice(0, 20));
  }

  async getUser() {
    if (!this.userId) return null;
    const result = await this.request('v3/user', { userId: this.userId }, { method: 'GET' });
    this.userInfo = result.Data || this.userInfo;
    return this.userInfo;
  }

  async checkToken() {
    if (!this.userId) return false;
    try {
      await this.getUser();
      return true;
    } catch (error) {
      if (error instanceof RegisterRequiredError) throw error;
      return false;
    }
  }

  async draw() {
    try {
      const count = await this.request('v3/today.draw.count', {}, { method: 'GET' });
      if (Number(count.Data && count.Data.count) !== 0) {
        this.a.ctx.log.info('今日已抽奖');
        return { alreadyDone: true, message: '今日已抽奖' };
      }
      const result = await this.request('v3/luck.draw', {});
      const prize = (result.Data && result.Data.prize_name) || '奖励';
      this.a.ctx.log.info('抽奖成功：' + prize);
      return { alreadyDone: false, message: '抽奖获得 ' + prize };
    } catch (error) {
      if (error instanceof SessionExpiredError) throw error;
      this.a.ctx.log.warn('抽奖失败：' + (error.message || error));
      return { alreadyDone: false, message: '抽奖失败：' + (error.message || error) };
    }
  }

  async sign() {
    try {
      const result = await this.request('v3/sign', { from: 'group' });
      const data = result.Data || {};
      const days = numeric(data.serialDays);
      const gained = numeric(data.score);
      const balance = numeric(data.scoreCount);
      return {
        ok: true,
        alreadyDone: false,
        message:
          '签到成功' +
          (days === null ? '' : '，连续 ' + days + ' 天') +
          (gained === null ? '' : '，获得 ' + gained + ' 酷币'),
        balance,
        gained,
      };
    } catch (error) {
      if (error instanceof SessionExpiredError) throw error;
      if (/已签|重复|今日|13006/.test(String(error.message || ''))) {
        return { ok: true, alreadyDone: true, message: '今日已签到' };
      }
      return { ok: false, alreadyDone: false, message: '签到失败：' + (error.message || error) };
    }
  }

  async execute() {
    await this.getUser();
    const draw = await this.draw();
    const sign = await this.sign();
    let balance = sign.balance;
    if (balance === null) {
      const latest = await this.getUser();
      balance = numeric(latest && (latest.score ?? latest.points ?? latest.coolCoin));
    }
    return { ...sign, balance, draw };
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
      if (error instanceof RegisterRequiredError) throw error;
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
    const task = new IqooTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired('iQOO 社区需要先登录/注册：' + error.message, {
          details: { action: 'register', ...(error.details || {}) },
        });
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    const balance = typeof result.balance === 'number' ? result.balance : null;
    if (balance !== null) {
      await ctx.points.sync({
        balance,
        estimated: false,
        rulesText: 'iQOO 社区签到与任务获得酷币，具体以小程序页面为准',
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
              pointsAfter: balance,
              earned: typeof result.gained === 'number' ? result.gained : undefined,
            },
      data: { balance, draw: result.draw && result.draw.message },
    };
  },
  IqooTask,
  __test: { encodeValue, encodeQuery, isTokenError, numeric },
};
