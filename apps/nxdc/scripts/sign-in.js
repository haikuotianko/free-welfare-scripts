'use strict';

/**
 * 奈雪（pin-dao）小程序每日签到。
 *
 * 迁移自青龙脚本 nxdc.js：
 *   - code 换 token：POST /passport/authenticate/wxapp/verify/grc
 *   - 每个请求体为 { common, params }，common 带 nonce/openId/timestamp/signature
 *   - signature = base64(hmac_sha1(SIGN_SECRET, `nonce=<nonce>&openId=<OPEN_ID>&timestamp=<timestamp>`))
 *   - POST /user/sign/records 查签到状态，POST /user/sign/save 签到
 *   - 业务成功码 code=0；save 还要求 data.flag 为真
 *
 * OPEN_ID / SIGN_SECRET 是小程序固定应用常量，非个人凭证。
 * 原脚本没有积分余额接口，也没有商品/优惠券列表接口，因此只做签到。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxab7430e6e8b9a4ab';
const OPEN_ID = 'QL6ZOftGzbziPlZwfiXM';
const SIGN_SECRET = 'sArMTldQ9tqU19XIRDMWz7BO5WaeBnrezA';
const LOGIN_URL = 'https://tm-api.pin-dao.cn/passport/authenticate/wxapp/verify/grc';
const WEB_BASE = 'https://tm-web.pin-dao.cn';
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

/** 登录态失效，需要用新 code 重新登录。 */
class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

/** 登录未返回 token：该微信号可能未注册奈雪会员。 */
class RegisterRequiredError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RegisterRequiredError';
    this.details = details || {};
  }
}

/** 安全转对象。 */
function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/** 取数字，失败返回 null。 */
function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** 截断日志里的响应内容。 */
function short(value, max = 300) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (!text) return '';
  return text.length > max ? text.slice(0, max) + '...' : text;
}

/** token 失效判断，沿用原脚本的重登语义。 */
function isTokenError(error) {
  const code = Number(error && error.code);
  const message = String((error && error.message) || '');
  return code === 401 || code === 403 || /token|登录|未授权|授权|失效|过期|401|403/i.test(message);
}

/** 随机 6 位数字 nonce；避免前导 0，保证 JSON number 与签名原文一致。 */
function randomNonce() {
  return String(100000 + Math.floor(Math.random() * 900000));
}

/** 16 位数字字符串，登录请求头 iv 用。 */
function randomDigits(length) {
  let text = '';
  for (let index = 0; index < length; index += 1) text += Math.floor(Math.random() * 10);
  return text;
}

/** 北京时间日期。 */
function chinaDateParts() {
  const date = new Date(Date.now() + 8 * 3600 * 1000);
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  };
}

/** 从登录响应里找 token（保留原脚本的字段优先级）。 */
function extractToken(data) {
  if (!data || typeof data !== 'object') return '';
  const inner = asObject(data.data);
  for (const key of ['token', 'accessToken', 'access_token', 'authToken', 'memberToken']) {
    const value = data[key] || inner[key];
    if (value && String(value) !== 'null') return String(value);
  }
  return '';
}

/** 解析 JSON 响应；HTTP 非 2xx 时也尽量读取业务报文。 */
function jsonOf(response) {
  const value = response && response.data;
  if (value && typeof value === 'object') return value;
  const text = String(
    (response && response.text) || (typeof value === 'string' ? value : ''),
  ).trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch (error) {
    return { message: text.slice(0, 300) };
  }
}

class NxdcTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
  }

  buildRequestData(extra) {
    const nonce = randomNonce();
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = this.a.ctx.crypto.hmac(
      'sha1',
      SIGN_SECRET,
      `nonce=${nonce}&openId=${OPEN_ID}&timestamp=${timestamp}`,
      'base64',
    );
    const common = {
      platform: 'wxapp',
      version: '6.0.42',
      imei: '',
      osn: 'microsoft',
      sv: 'Windows 10 x64',
      lat: '',
      lng: '',
      lang: 'zh_CN',
      currency: 'CNY',
      timeZone: '',
      nonce: Number(nonce),
      openId: OPEN_ID,
      timestamp,
      signature,
    };
    const params = {
      businessType: 1,
      brand: 26000252,
      tenantId: 1,
      channel: 2,
      stallType: null,
      storeId: '',
      storeType: '',
      cityId: '',
      ...(extra || {}),
    };
    return { common, params };
  }

  async postJson(url, payload, headers) {
    const response = await this.a.request({
      method: 'POST',
      url,
      headers,
      body: payload,
      timeoutMs: 20000,
    });
    return { status: response.status, body: jsonOf(response) };
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const payload = this.buildRequestData({
      appId: MINI_APP_ID,
      dAId: '',
      type: 3,
      wxappCode: code,
      regChannelCode: '|1027',
    });
    const { status, body } = await this.postJson(LOGIN_URL, payload, {
      Host: 'tm-api.pin-dao.cn',
      Authorization: 'Bearer null',
      'User-Agent': USER_AGENT,
      xweb_xhr: '1',
      storeId: '',
      'Content-Type': 'application/json',
      iv: randomDigits(16),
      Accept: '*/*',
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/1/page-frame.html',
    });

    this.token = extractToken(body);
    if (!this.token) {
      throw new RegisterRequiredError(
        '登录未返回 token（该微信号可能未注册奈雪会员）: ' + short(body),
        {
          step: 'login',
          status,
          code: body && body.code,
          message: String((body && (body.message || body.msg)) || '').slice(0, 200),
        },
      );
    }
    await this.saveCache();
    this.a.ctx.log.info('登录成功');
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (cached && cached.token) {
      this.token = String(cached.token);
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

  async callApi(pathname, params) {
    const payload = this.buildRequestData(params);
    const { status, body } = await this.postJson(WEB_BASE + pathname, payload, {
      'User-Agent': USER_AGENT,
      Authorization: 'Bearer ' + this.token,
      Referer: WEB_BASE + '/',
      Origin: WEB_BASE,
      'Content-Type': 'application/json',
    });
    return { status, body };
  }

  async queryRecords() {
    const { year, month, day } = chinaDateParts();
    const monthStart = year + '-' + String(month).padStart(2, '0') + '-01';
    const today = year + '-' + String(month).padStart(2, '0') + '-' + String(day).padStart(2, '0');
    const { status, body } = await this.callApi('/user/sign/records', {
      signDate: monthStart,
      startDate: today,
    });

    if (Number(body.code) !== 0) {
      const error = new ApiError(
        body.message || body.msg || short(body),
        body.code,
        status,
      );
      if (isTokenError(error)) throw new SessionExpiredError(error.message);
      throw error;
    }
    this.a.ctx.log.info('签到记录查询成功');
    return asObject(body.data);
  }

  async saveSign(today) {
    const { status, body } = await this.callApi('/user/sign/save', { signDate: today });
    if (Number(body.code) !== 0) {
      const message = body.message || body.msg || short(body);
      if (/已签|签到过|重复/.test(String(message))) {
        return { ok: true, alreadyDone: true, message: '今日已签到（' + message + '）', signCount: null };
      }
      const error = new ApiError(message, body.code, status);
      if (isTokenError(error)) throw new SessionExpiredError(error.message);
      throw error;
    }

    const data = asObject(body.data);
    const signCount = numeric(data.signCount);
    if (data.flag) {
      return {
        ok: true,
        alreadyDone: false,
        message: '签到成功' + (signCount === null ? '' : '，累计 ' + signCount + ' 天'),
        signCount,
      };
    }
    return {
      ok: false,
      alreadyDone: false,
      message: '签到失败：接口未返回成功标记',
      signCount,
    };
  }

  async signFlow() {
    const { year, month, day } = chinaDateParts();
    const today = year + '-' + String(month).padStart(2, '0') + '-' + String(day).padStart(2, '0');
    const records = await this.queryRecords();
    const signCount = numeric(records.signCount);

    if (records.status) {
      const message = '今日已签到' + (signCount === null ? '' : '，累计 ' + signCount + ' 天');
      return { ok: true, alreadyDone: true, message, signCount };
    }

    const result = await this.saveSign(today);
    return {
      ok: result.ok,
      alreadyDone: result.alreadyDone,
      message: result.message,
      signCount: result.signCount === null ? signCount : result.signCount,
    };
  }

  async run() {
    const usedCache = await this.loadCache();
    if (usedCache) this.a.ctx.log.info('使用缓存 token');

    try {
      if (!this.token) await this.login();
      return await this.signFlow();
    } catch (error) {
      if (!usedCache || !(error instanceof SessionExpiredError)) throw error;
      this.a.ctx.log.info('token 失效，重新登录');
      await this.clearCache();
      await this.login();
      return this.signFlow();
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new NxdcTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired(
          '奈雪登录未返回 token：该微信号可能未注册奈雪会员，请先在小程序完成注册后重试',
          {
            details: {
              action: 'register',
              step: 'login',
              ...error.details,
            },
          },
        );
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      if (error instanceof ApiError) {
        ctx.log.warn('签到失败：' + error.message);
        return {
          ok: false,
          message: error.message,
          details: { code: error.code, status: error.status },
        };
      }
      throw error;
    }

    const signCount = typeof result.signCount === 'number' ? result.signCount : null;
    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: signCount === null ? undefined : { signDays: signCount },
      data: signCount === null ? undefined : { signCount },
    };
  },
  NxdcTask,
  __test: { isTokenError, numeric, extractToken, chinaDateParts, randomNonce },
};
