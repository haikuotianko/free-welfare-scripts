'use strict';

/**
 * 海信爱家小程序每日签到。
 *
 * 迁移自青龙脚本 hisense_aijia.js，保留原接口、请求头、签名与 AES 加密：
 *   - 登录：手机号授权 phoneCode -> POST /weixintv/oauth/login4MiniAPPByPhone
 *   - 刷新：POST /MobileMiniAppAPI/1.2/adapter/refreshToken
 *   - quickLogin / getLoginKey（保留原脚本的备用登录链路）
 *   - 用户资料：GET /MobileMiniAppAPI/s/6.3/account/getCustomerProfile
 *   - 积分：POST /AIoTPointsMall/gw/svc/HiScore/1.0/userPoints
 *   - 签到状态/签到：POST /AIoTPointsMall/gw/svc/HiVip/1.0/getCheckInStatus、/checkIn
 *   - 签到任务：GET /vodapptv/5.10/sceneParams/data/get
 *
 * 签名：
 *   WEB_CN_GW -> 请求头 X-Sign-For + appKey=commonweb
 *   WEB_CN    -> body.sign + body.appKey=commonweb
 *   sign = base64(md5(待签名串 + SIGN_APP_SECRET))
 *   手机号 mobile 字段使用 AES-256-CBC（key=secret，iv=secret 前 16 位）后 base64。
 *
 * 业务成功码：resultCode/code === 0（签到状态与签到为 code === 0）。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxf488d623a17cd7b5';
const PACKAGE_VERSION = '115';
const MINI_ID = '105';
const APP_PACKAGE = 'com.hisense.miniapp-aiot';
const FEATURE_CODE = '86100300000100100000fffe';
const APP_VERSION = 'm_p.16.000';
const DEFAULT_VALUE = '-1';
const DEFAULT_LICENSE = '-1';
const SOURCE_TYPE = 21;
const SIGN_APP_KEY = 'commonweb';
const SIGN_APP_SECRET = 'MORZRbkuiWxjp+SM4vR_GxY4pZxLZ6rn';
const POINT_BASE = 'https://mobile-aiot.hismarttv.com';
const WXTV_BASE = 'https://public-wxtv.hismarttv.com';
const MINI_MOBI_BASE = 'https://mini-mobi.hismarttv.com';
const ACCOUNT_BASE = 'https://portal-account.hismarttv.com';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT = 'Mozilla/5.0 MicroMessenger MiniProgramEnv/Windows';

/** 接口返回业务错误。 */
class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

/** 登录态失效，需要刷新 token 或重新登录。 */
class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

/** 需要用户在小程序内完成手机号授权/注册。 */
class RegisterRequiredError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RegisterRequiredError';
    this.details = details;
  }
}

function short(value, limit = 500) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (!text) return '';
  return text.length > limit ? text.slice(0, limit) + '...' : text;
}

function mask(value = '') {
  const text = String(value || '');
  if (!text) return '';
  if (text.length <= 12) return text.slice(0, 3) + '***';
  return text.slice(0, 6) + '***' + text.slice(-6);
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function asObject(value) {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (error) {
      return {};
    }
  }
  return value && typeof value === 'object' ? value : {};
}

function firstString() {
  for (let index = 0; index < arguments.length; index += 1) {
    const value = arguments[index];
    if (typeof value === 'string' && value) return value;
  }
  return '';
}

function randHex(len = 4) {
  return Math.floor(Math.random() * Math.pow(16, len)).toString(16);
}

function generateDeviceId() {
  const identifier = (
    '0' + MINI_ID + '0' + Date.now().toString(16) + randHex(8) + randHex(8)
  ).slice(0, 32);
  return FEATURE_CODE + identifier;
}

function cleanPayload(data = {}) {
  return Object.entries(data || {}).reduce((result, [key, value]) => {
    if (value === undefined || value === null || Number.isNaN(value)) return result;
    result[key] = value;
    return result;
  }, {});
}

function md5Base64(crypto, text) {
  return Buffer.from(crypto.md5(text), 'hex').toString('base64');
}

function signString(crypto, data, postAndJSON = false) {
  let text = '';
  if (postAndJSON) {
    text = typeof data === 'string' ? data : JSON.stringify(data || {});
  } else if (typeof data === 'string') {
    text = data;
  } else {
    text = Object.keys(data || {})
      .map((key) => {
        let value = data[key];
        if (value === '' || value === null || value === undefined) return '';
        if (typeof value === 'object') value = JSON.stringify(value);
        return key + '=' + value;
      })
      .filter(Boolean)
      .sort()
      .join('&');
  }
  return md5Base64(crypto, text + SIGN_APP_SECRET);
}

function encryptByAppKey(crypto, value) {
  if (!value) return '';
  return crypto.aesEncrypt(String(value), SIGN_APP_SECRET, {
    mode: 'cbc',
    iv: SIGN_APP_SECRET.slice(0, 16),
    keyEncoding: 'utf8',
    inputEncoding: 'utf8',
    output: 'base64',
    padding: true,
  });
}

function decryptByAppKey(crypto, value) {
  if (!value) return '';
  try {
    return crypto.aesDecrypt(String(value), SIGN_APP_SECRET, {
      mode: 'cbc',
      iv: SIGN_APP_SECRET.slice(0, 16),
      keyEncoding: 'utf8',
      output: 'base64',
    });
  } catch (error) {
    return String(value);
  }
}

function isTokenError(data) {
  const text = short(data, 1000) || '';
  const source = data && typeof data === 'object' ? data : {};
  const code = source.resultCode === undefined || source.resultCode === null
    ? source.code
    : source.resultCode;
  return (
    /token|登录|未登录|失效|access/i.test(text) ||
    ['A00001', 'B0101', 'B0102', '401', 401].indexOf(code) >= 0
  );
}

function addSearch(url, params = {}) {
  const parsed = new URL(url);
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') {
      parsed.searchParams.set(key, String(value));
    }
  });
  return parsed.toString();
}

function normalizeMaybeJson(value) {
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch (error) {
      return value;
    }
  }
  if (!value || typeof value !== 'object') return value;
  const output = Array.isArray(value) ? [] : {};
  for (const [key, item] of Object.entries(value)) output[key] = normalizeMaybeJson(item);
  return output;
}

function extractSceneParam(response, sceneCode) {
  let pageParams = [];
  if (response && response.pageParams) pageParams = response.pageParams;
  else if (response && response.data && response.data.pageParams) pageParams = response.data.pageParams;

  if (Array.isArray(pageParams)) {
    const item = pageParams.find((value) => value && value.sceneCode === sceneCode) || pageParams[0] || {};
    return normalizeMaybeJson(item);
  }
  if (response && response[sceneCode] !== undefined) return normalizeMaybeJson(response[sceneCode]);
  if (response && response.data !== undefined) return normalizeMaybeJson(response.data);
  return normalizeMaybeJson(response || {});
}

function findTaskId(value) {
  if (!value || typeof value !== 'object') return '';
  if (value.mpSignInfo && value.mpSignInfo.taskId) return value.mpSignInfo.taskId;
  if (value.taskId && /sign|签到/i.test(JSON.stringify(value).slice(0, 300))) return value.taskId;
  for (const item of Object.values(value)) {
    const found = findTaskId(item);
    if (found) return found;
  }
  return '';
}

function formatSignStatus(status = {}) {
  const today = status.signedToday ? '已签' : '未签';
  const days = status.keepSigningDays === undefined || status.keepSigningDays === null
    ? 0
    : status.keepSigningDays;
  const rewards = Array.isArray(status.rewardSignTaskList) ? status.rewardSignTaskList : [];
  const next = rewards[Math.max(0, Number(days) || 0)] || rewards[0] || {};
  const point = Number(next.rewardType) === 130 ? next.rewardNum : '';
  return (
    '今日' +
    today +
    '，连续' +
    days +
    '天' +
    (point !== '' && point !== undefined ? '，下次奖励' + point + '积分' : '')
  );
}

class HisenseTask {
  constructor(adapter) {
    this.a = adapter;
    this.customerId = '';
    this.accessToken = '';
    this.refreshToken = '';
    this.loginKey = '';
    this.phone = '';
    this.deviceId = generateDeviceId();
  }

  requestHeaders(contentType = 'application/json') {
    return {
      Accept: '*/*',
      'content-type': contentType,
      'User-Agent': USER_AGENT,
      Referer:
        'https://servicewechat.com/' + MINI_APP_ID + '/' + PACKAGE_VERSION + '/page-frame.html',
    };
  }

  async request(method, base, urlPath, data = {}, options = {}) {
    const upperMethod = String(method || 'GET').toUpperCase();
    const url = urlPath.indexOf('http') === 0 ? urlPath : base + urlPath;
    const contentType = options.contentType || 'application/json';
    const postAndJSON = upperMethod === 'POST' && contentType.indexOf('json') >= 0;
    const payload = cleanPayload(Object.assign({ _t: Date.now() }, data || {}));
    const headers = this.requestHeaders(contentType);

    if (options.signType === 'WEB_CN_GW') {
      headers['X-Sign-For'] = signString(this.a.ctx.crypto, payload, postAndJSON);
      headers.appKey = SIGN_APP_KEY;
    } else if (options.signType === 'WEB_CN') {
      payload.sign = signString(this.a.ctx.crypto, payload, postAndJSON);
      payload.appKey = SIGN_APP_KEY;
    }

    let response;
    try {
      response = await this.a.request({
        method: upperMethod,
        url,
        headers,
        query: upperMethod === 'GET' ? payload : undefined,
        body: upperMethod === 'GET' ? undefined : payload,
        timeoutMs: options.timeout || 30000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    return {
      status: response.status,
      data: response.data,
      text: response.text || short(response.data),
    };
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (!cached || typeof cached !== 'object') return;
    this.customerId = this.customerId || String(cached.customerId || '');
    this.accessToken = this.accessToken || String(cached.accessToken || '');
    this.refreshToken = this.refreshToken || String(cached.refreshToken || '');
    this.loginKey = this.loginKey || String(cached.loginKey || '');
    this.phone = this.phone || String(cached.phone || '');
  }

  async saveCache(extra = {}) {
    const payload = Object.assign(
      {},
      this.customerId ? { customerId: this.customerId } : {},
      this.accessToken ? { accessToken: this.accessToken } : {},
      this.refreshToken ? { refreshToken: this.refreshToken } : {},
      this.loginKey ? { loginKey: this.loginKey } : {},
      this.phone ? { phone: this.phone } : {},
      extra,
      { updatedAt: new Date().toISOString() },
    );
    await this.a.cacheSet('auth', payload, CACHE_TTL_SECONDS);
  }

  async clearAuth() {
    // 只删除缓存，保留内存中的 accessToken/refreshToken，便于先尝试 refreshToken。
    await this.a.cacheDelete('auth');
  }

  async getPhoneAuthData() {
    let auth;
    try {
      auth = await this.a.ctx.yyb.getPhoneAuth({ appId: MINI_APP_ID });
    } catch (error) {
      throw new RegisterRequiredError('获取手机号授权失败：' + (error.message || error), {
        action: 'register',
        step: 'getPhoneAuth',
      });
    }
    if (!auth) {
      throw new RegisterRequiredError('YYB 未返回手机号授权数据，请先在小程序内完成手机号授权/注册', {
        action: 'register',
        step: 'getPhoneAuth',
      });
    }

    const raw = asObject(auth.raw);
    const data = asObject(auth.data);
    const rawData = asObject(raw.data);
    const dataRaw = asObject(data.raw);
    const dataRawData = asObject(dataRaw.data);
    const result = asObject(auth.result);

    return {
      phoneCode: firstString(
        auth.code,
        auth.authCode,
        auth.phoneCode,
        raw.code,
        raw.authCode,
        raw.phoneCode,
        data.code,
        data.authCode,
        data.phoneCode,
        dataRaw.code,
        dataRaw.phoneCode,
        dataRawData.code,
        dataRawData.phoneCode,
        result.code,
        result.phoneCode,
      ),
      encryptedData: firstString(
        auth.encryptedData,
        raw.encryptedData,
        data.encryptedData,
        dataRaw.encryptedData,
      ),
      iv: firstString(auth.iv, raw.iv, data.iv, dataRaw.iv),
      phone: firstString(
        auth.phone,
        auth.purePhoneNumber,
        raw.phone,
        raw.purePhoneNumber,
        data.phone,
        data.purePhoneNumber,
        dataRaw.mobile,
        dataRawData.mobile,
        dataRawData.mobilePhone,
        rawData.mobile,
        rawData.mobilePhone,
      ),
    };
  }

  async refreshAccessToken() {
    if (!this.accessToken || !this.refreshToken) return false;
    let response;
    try {
      response = await this.request(
        'POST',
        MINI_MOBI_BASE,
        '/MobileMiniAppAPI/1.2/adapter/refreshToken',
        {
          token: this.accessToken,
          refreshToken: this.refreshToken,
        },
      );
    } catch (error) {
      this.a.ctx.log.warn('refreshToken 刷新请求失败：' + (error.message || error));
      return false;
    }

    const outer = asObject(response.data);
    const data = asObject(outer.data);
    if (
      response.status === 200 &&
      Number(outer.resultCode) === 0 &&
      Number(data.resultCode) === 0 &&
      data.token
    ) {
      this.accessToken = String(data.token);
      this.refreshToken = String(data.refreshToken || this.refreshToken);
      this.customerId = String(data.customerId || this.customerId);
      await this.saveCache({ loginType: 'refreshToken' });
      this.a.ctx.log.info(
        'refreshToken 刷新成功：' + (this.customerId ? mask(this.customerId) : '已刷新'),
      );
      return true;
    }

    this.a.ctx.log.warn('refreshToken 刷新失败：' + short(response.data, 300));
    return false;
  }

  async loginByLoginKey() {
    if (!this.loginKey) return false;
    let response;
    try {
      response = await this.request(
        'POST',
        ACCOUNT_BASE,
        '/mobile/s/quickLogin',
        {
          serverCode: 9006,
          requestSource: 2,
          qrCodeFlag: 0,
          accCategory: 'newminihxaj',
          termType: '1',
          loginKey: this.loginKey,
          sid: 'sid-' + Date.now() + '-' + randHex(),
        },
        { signType: 'WEB_CN_GW' },
      );
    } catch (error) {
      this.a.ctx.log.warn('loginKey 登录请求失败：' + (error.message || error));
      return false;
    }

    const outer = asObject(response.data);
    const data = asObject(outer.data);
    const tokenInfo = asObject(data.tokenInfo);
    if (response.status === 200 && Number(data.resultCode) === 0 && tokenInfo.token) {
      this.customerId = String(tokenInfo.customerId || this.customerId);
      this.accessToken = String(tokenInfo.token);
      this.refreshToken = String(tokenInfo.refreshToken || this.refreshToken);
      await this.saveCache({ loginType: 'loginKey' });
      this.a.ctx.log.info(
        'loginKey 登录成功：' + (this.customerId ? mask(this.customerId) : '已登录'),
      );
      return true;
    }

    this.a.ctx.log.warn('loginKey 登录失败：' + short(response.data, 300));
    return false;
  }

  async fetchLoginKey() {
    if (!this.accessToken || this.loginKey) return;
    let response;
    try {
      response = await this.request(
        'GET',
        ACCOUNT_BASE,
        '/mobile/st/getLoginKey',
        {
          accessToken: this.accessToken,
          keyType: 1,
        },
        { signType: 'WEB_CN_GW' },
      );
    } catch (error) {
      this.a.ctx.log.warn('loginKey 获取请求失败：' + (error.message || error));
      return;
    }

    const outer = asObject(response.data);
    const data = asObject(outer.data);
    if (response.status === 200 && Number(data.resultCode) === 0 && data.loginKey) {
      this.loginKey = String(data.loginKey);
      await this.saveCache({ loginType: 'loginKey' });
      this.a.ctx.log.info('loginKey 已缓存');
    } else {
      this.a.ctx.log.warn('loginKey 获取失败：' + short(response.data, 300));
    }
  }

  async loginByPhoneAuth() {
    const auth = await this.getPhoneAuthData();
    if (auth.phone) this.phone = this.phone || auth.phone;

    let payload;
    if (auth.phoneCode) {
      payload = {
        deviceId: this.deviceId,
        phoneCode: auth.phoneCode,
        miniId: MINI_ID,
        sid: this.a.ctx.crypto.uuid(),
      };
    } else if (auth.encryptedData && auth.iv) {
      const loginCode = await this.a.getCode({ appId: MINI_APP_ID });
      if (!loginCode) {
        throw new RegisterRequiredError('YYB 未返回微信 code，无法完成手机号授权登录', {
          action: 'register',
          step: 'getCode',
        });
      }
      payload = {
        deviceId: this.deviceId,
        iv: auth.iv,
        loginCode,
        encryptedData: auth.encryptedData,
        miniId: MINI_ID,
        sid: this.a.ctx.crypto.uuid(),
      };
    } else {
      throw new RegisterRequiredError('YYB 未返回手机号授权 code，请先在小程序内完成手机号授权/注册', {
        action: 'register',
        step: 'getPhoneAuth',
      });
    }

    const response = await this.request(
      'POST',
      WXTV_BASE,
      '/weixintv/oauth/login4MiniAPPByPhone',
      payload,
      { signType: 'WEB_CN' },
    );
    const data = asObject(response.data);
    if (response.status === 200 && Number(data.resultCode) === 0 && data.token) {
      this.customerId = String(data.customerId || this.customerId);
      this.accessToken = String(data.token);
      this.refreshToken = String(data.refreshToken || this.refreshToken);
      await this.saveCache({ loginType: 'phoneAuth' });
      this.a.ctx.log.info(
        '手机号授权登录成功：' + (this.customerId ? mask(this.customerId) : '已登录'),
      );
      return true;
    }

    const detail = asObject(data.data);
    const message = detail.errorDesc || data.errorDesc || data.message || short(data, 300);
    throw new RegisterRequiredError('手机号授权登录失败：' + message, {
      action: 'register',
      step: 'login4MiniAPPByPhone',
    });
  }

  async relogin() {
    if (await this.refreshAccessToken()) {
      await this.fetchLoginKey();
      return;
    }
    if (await this.loginByLoginKey()) {
      await this.fetchLoginKey();
      return;
    }
    if (await this.loginByPhoneAuth()) {
      await this.fetchLoginKey();
      return;
    }
    throw new RegisterRequiredError('未获取到海信爱家登录态，请先在小程序内完成手机号授权/注册', {
      action: 'register',
      step: 'ensureLogin',
    });
  }

  async ensureLogin() {
    await this.loadCache();
    if (this.accessToken && this.customerId) {
      this.a.ctx.log.info('使用缓存登录态：' + mask(this.customerId));
      return;
    }
    await this.relogin();
  }

  commonPointParams() {
    const mobile = this.phone
      ? encryptByAppKey(this.a.ctx.crypto, this.phone)
      : '';
    return {
      customerId: String(this.customerId),
      mobile,
      accessToken: this.accessToken,
      appType: MINI_ID,
    };
  }

  commonSignParams() {
    const mobile = this.phone
      ? encryptByAppKey(this.a.ctx.crypto, this.phone)
      : '';
    return {
      deviceId: this.deviceId,
      appPackageName: APP_PACKAGE,
      appVersionName: DEFAULT_VALUE,
      appVersionCode: DEFAULT_VALUE,
      license: DEFAULT_LICENSE,
      appVersion: APP_VERSION,
      deviceExt: 'Windows',
      userType: '1',
      customerId: String(this.customerId),
      mobile,
      accessToken: this.accessToken,
      userId: String(this.customerId),
    };
  }

  async pointScore(pathname, data = {}) {
    const response = await this.request(
      'POST',
      POINT_BASE,
      pathname,
      Object.assign({}, this.commonPointParams(), data),
      { signType: 'WEB_CN_GW' },
    );
    const raw = response.data;
    if (response.status !== 200 || isTokenError(raw)) {
      const message = pathname + '失败: ' + short(raw, 500);
      if (response.status === 401 || isTokenError(raw)) throw new SessionExpiredError(message);
      const body = asObject(raw);
      throw new ApiError(message, body.resultCode === undefined ? body.code : body.resultCode, response.status);
    }
    return asObject(raw);
  }

  async pointSign(pathname, data = {}, query = {}) {
    const url = Object.keys(query).length
      ? addSearch(POINT_BASE + pathname, query)
      : POINT_BASE + pathname;
    const response = await this.request(
      'POST',
      '',
      url,
      Object.assign({}, this.commonSignParams(), data),
      { signType: 'WEB_CN_GW' },
    );
    const raw = response.data;
    if (response.status !== 200 || isTokenError(raw)) {
      const message = pathname + '失败: ' + short(raw, 500);
      if (response.status === 401 || isTokenError(raw)) throw new SessionExpiredError(message);
      const body = asObject(raw);
      throw new ApiError(message, body.resultCode === undefined ? body.code : body.resultCode, response.status);
    }
    return asObject(raw);
  }

  async queryProfile() {
    const response = await this.request(
      'GET',
      '',
      POINT_BASE + '/MobileMiniAppAPI/s/6.3/account/getCustomerProfile',
      {
        accessToken: this.accessToken,
        timeStamp: Math.floor(Date.now() / 1000),
        customerId: this.customerId,
        randStr: this.a.ctx.crypto.uuid().replace(/-/g, ''),
      },
      { signType: 'WEB_CN_GW' },
    );

    const body = asObject(response.data);
    if (response.status === 200 && Number(body.resultCode) === 0) {
      const data = asObject(body.data);
      const encryptedMobile = String(data.mobilePhone || '');
      const decrypted = decryptByAppKey(this.a.ctx.crypto, encryptedMobile);
      if (decrypted && decrypted !== encryptedMobile) this.phone = decrypted;
      await this.saveCache();
      this.a.ctx.log.info(
        '用户信息已更新' + (data.nickName ? '：' + data.nickName : ''),
      );
      return data;
    }

    if (response.status === 401 || isTokenError(response.data)) {
      throw new SessionExpiredError('用户信息查询失败：' + short(response.data, 300));
    }
    this.a.ctx.log.warn('用户信息查询失败：' + short(response.data, 300));
    return null;
  }

  async queryPoints() {
    const result = await this.pointScore(
      '/AIoTPointsMall/gw/svc/HiScore/1.0/userPoints',
      {},
    );
    if (Number(result.resultCode) !== 0) {
      throw new ApiError('积分查询失败: ' + short(result, 500), result.resultCode);
    }
    const data = asObject(result.data);
    const balance = numeric(data.totalScore);
    this.a.ctx.log.info('总积分：' + (balance === null ? 0 : balance));
    return balance;
  }

  async queryTodayRecords() {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const end = new Date();
    end.setHours(23, 59, 59, 999);

    let result;
    try {
      result = await this.pointScore(
        '/AIoTPointsMall/gw/svc/HiScore/1.0/userPointRecords',
        {
          pageNo: '1',
          pageSize: '100',
          startTime: start.getTime(),
          endTime: end.getTime(),
        },
      );
    } catch (error) {
      if (error instanceof SessionExpiredError) throw error;
      this.a.ctx.log.warn('今日积分记录查询失败：' + (error.message || error));
      return { list: [], income: null };
    }

    const data = asObject(result.data);
    if (Number(result.resultCode) !== 0 && data.resultCode !== 'B0306') {
      this.a.ctx.log.warn('今日积分记录查询失败：' + short(result, 500));
      return { list: [], income: null };
    }
    const list = Array.isArray(data.entities) ? data.entities : [];
    const income = list
      .filter((item) => Number(item.type) === 1)
      .reduce((sum, item) => sum + Number(item.score || 0), 0);
    this.a.ctx.log.info('今日获得积分：' + income);
    if (list.length) {
      this.a.ctx.log.info(
        '今日记录：' +
          list
            .slice(0, 5)
            .map((item) => (item.scoreName || item.name || '积分') + '+' + (item.score || 0))
            .join('；'),
      );
    }
    return { list, income };
  }

  async getSceneParam(sceneCode) {
    const response = await this.request(
      'GET',
      WXTV_BASE,
      '/vodapptv/5.10/sceneParams/data/get',
      {
        accessToken: this.accessToken,
        type: 2,
        sceneCode,
      },
      { signType: 'NONE' },
    );
    if (response.status !== 200 || Number(asObject(response.data).resultCode) !== 0) {
      if (response.status === 401 || isTokenError(response.data)) {
        throw new SessionExpiredError('编排查询失败：' + short(response.data, 300));
      }
      throw new ApiError('编排查询失败: ' + short(response.data, 500));
    }
    return extractSceneParam(response.data, sceneCode);
  }

  async getSignTaskId() {
    const env = this.a.ctx.env;
    const override =
      env && typeof env.getString === 'function'
        ? env.getString('hisense_aijia_sign_task_id', '')
        : '';
    if (override) {
      this.a.ctx.log.info('使用配置签到任务ID：' + override);
      return override;
    }

    const scene = await this.getSceneParam('STATIC_AILIFE_SIGN_INFO');
    const taskId = findTaskId(scene);
    if (!taskId) throw new ApiError('未解析到签到 taskId: ' + short(scene, 500));
    this.a.ctx.log.info('签到任务ID：' + taskId);
    return taskId;
  }

  async querySignStatus(taskId) {
    const result = await this.pointSign(
      '/AIoTPointsMall/gw/svc/HiVip/1.0/getCheckInStatus',
      {
        taskId,
        sourceType: SOURCE_TYPE,
      },
    );
    const code = result.code === undefined || result.code === null ? '1' : result.code;
    if (String(code) !== '0') {
      if (isTokenError(result)) {
        throw new SessionExpiredError('签到状态查询失败：' + short(result, 300));
      }
      throw new ApiError('签到状态查询失败: ' + short(result, 500), result.code);
    }
    const status = asObject(result.checkInStatus);
    this.a.ctx.log.info('签到状态：' + formatSignStatus(status));
    return status;
  }

  async signIn(taskId, status = {}) {
    if (status.signedToday) {
      this.a.ctx.log.info('今日已签到');
      return { ok: true, alreadyDone: true, message: '今日已签到' };
    }

    const rewards = Array.isArray(status.rewardSignTaskList) ? status.rewardSignTaskList : [];
    const days = Number(status.keepSigningDays || 0);
    const reward = rewards[Math.max(0, days)] || rewards[0] || {};
    if (reward.rewardType !== undefined && Number(reward.rewardType) !== 130) {
      this.a.ctx.log.info('当前奖励类型异常，跳过签到');
      return {
        ok: true,
        alreadyDone: false,
        skipped: true,
        message: '当前奖励类型非积分，跳过签到',
      };
    }

    const now = Date.now();
    const result = await this.pointSign(
      '/AIoTPointsMall/gw/svc/HiVip/1.0/checkIn',
      {
        returnCheckInStatus: false,
        requestId: 'ailife_sign-' + now + '-' + randHex(),
        taskId,
        reportToGroup: 1,
        requestTime: String(now),
      },
      { customerId: this.customerId },
    );

    const code = result.code === undefined || result.code === null ? '1' : result.code;
    if (String(code) === '0') {
      const rewardNum = numeric(reward.rewardNum);
      this.a.ctx.log.info(
        '签到成功' + (rewardNum === null ? '' : '，预计获得' + rewardNum + '积分'),
      );
      return {
        ok: true,
        alreadyDone: false,
        message: '签到成功' + (rewardNum === null ? '' : '，预计获得' + rewardNum + '积分'),
        reward: rewardNum,
      };
    }

    const message = result.message || result.msg || short(result, 300);
    if (/已签|重复|today/i.test(String(message))) {
      this.a.ctx.log.info('今日已签到：' + message);
      return { ok: true, alreadyDone: true, message: '今日已签到' };
    }
    this.a.ctx.log.warn('签到失败：' + message);
    return { ok: false, alreadyDone: false, message: '签到失败：' + message };
  }

  async doFlow() {
    await this.queryProfile();
    const before = await this.queryPoints();
    const records = await this.queryTodayRecords();
    const taskId = await this.getSignTaskId();
    const status = await this.querySignStatus(taskId);
    const sign = await this.signIn(taskId, status);

    let after = null;
    try {
      after = await this.queryPoints();
    } catch (error) {
      if (error instanceof SessionExpiredError) throw error;
      this.a.ctx.log.warn('签到后积分查询失败：' + (error.message || error));
    }

    return Object.assign({}, sign, {
      before,
      balance: after === null ? before : after,
      todayIncome: records.income,
      keepSigningDays: numeric(status.keepSigningDays),
    });
  }

  async run() {
    await this.ensureLogin();
    try {
      return await this.doFlow();
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) throw error;
      this.a.ctx.log.info('登录态失效，刷新/重新登录后重试一次');
      await this.clearAuth();
      await this.relogin();
      return this.doFlow();
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new HisenseTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired(error.message, {
          details: error.details || { action: 'register' },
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
        rulesText: '海信爱家每日签到获得积分，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: {
        ...(typeof result.before === 'number' ? { pointsBefore: result.before } : {}),
        ...(balance === null ? {} : { pointsAfter: balance }),
        ...(typeof result.todayIncome === 'number' ? { todayIncome: result.todayIncome } : {}),
      },
      data: {
        balance,
        todayIncome: result.todayIncome,
        keepSigningDays: result.keepSigningDays,
        reward: result.reward,
      },
    };
  },
  HisenseTask,
  __test: {
    isTokenError,
    numeric,
    short,
    signString,
    encryptByAppKey,
    decryptByAppKey,
  },
};
