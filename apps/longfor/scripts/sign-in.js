'use strict';

/**
 * 龙湖天街小程序签到。
 *
 * 迁移自青龙脚本 longfor.js：
 *   - code 换 token（checkLoginType + loginByMiniApp），token 缓存优先
 *   - 会员页 pageConfig 中解析签到 activity_no
 *   - 任务中台 page-info 查询签到状态，clock 签到（带顶象 DXRisk token）
 *   - 请求头、miniSign 签名、成功码与错误判断保持不变
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx50282644351869da';
const PAGE_VERSION = '506';
const API_VERSION = 'v1_25_0';
const APP_VERSION = '1.25.0';
const CHANNEL = 'C2';
const BU_CODE = 'C20400';
const BASE_HOST = 'https://gw2c-hw-open.longfor.com/supera';
const MEMBER_HOST = BASE_HOST + '/member';
const TASK_HOST = 'https://gw2c-hw-open.longfor.com/lmarketing-task-api-mvc-prod';
const MEMBER_GAIA_KEY = '98717e7a-a039-46af-8143-be7558a089c0';
const TASK_GAIA_KEY = 'c06753f1-3e68-437d-b592-b94656ea5517';
const MINI_SIGN_SECRET = 'Q74eKtH5LePYfSjIiflUbCL2gxjTa7rF';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) MicroMessenger/3.9.12 MiniProgramEnv/Windows WindowsWechat/WMPF';

const DX_MINI_CONFIG = {
  appId: 'd1a43734fc59aeae9f1562dbd70fdf54',
  server: 'https://ly-sta.longhu.net/udid/w1',
  cache: true,
  gps: true,
};
const DX_ALPHABET = 'S0DOZN9bBJyPV-qczRa3oYvhGlUMrdjW7m2CkE5_FuKiTQXnwe6pg8fs4HAtIL1x=';
const DX_KEY_MAP = {
  SDKVersion: 'sv',
  accuracy: 'ac',
  altitude: 'att',
  available: 'al',
  batteryLevel: 'bl',
  benchmarkLevel: 'bml',
  brand: 'bd',
  BSSID: 'bs',
  collectTime: 'ct',
  discovering: 'dc',
  fontSizeSetting: 'fss',
  horizontalAccuracy: 'ha',
  language: 'lang',
  latitude: 'lt',
  longitude: 'lgt',
  model: 'md',
  networkType: 'nt',
  pixelRatio: 'pr',
  platform: 'pf',
  screenHeight: 'sh',
  screenWidth: 'sw',
  secure: 'se',
  speed: 'sp',
  signalStrength: 'ss',
  statusBarHeight: '',
  supportMode: 'sm',
  system: 'sy',
  SSID: 'si',
  version: 'vs',
  verticalAccuracy: 'va',
  windowHeight: 'wh',
  windowWidth: 'ww',
  gps: 'gps',
};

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

/** 新账号需要注册/授权。 */
class RegistrationRequiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RegistrationRequiredError';
  }
}

function shortValue(value = '') {
  const text = String(value || '');
  return text ? text.slice(0, 4) + '***' + text.slice(-4) : '';
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function ok(code) {
  return ['200', '0000', '10000'].includes(String(code));
}

function tokenError(error) {
  const code = error && error.code;
  return (
    [401, 801007, 900005, 900006].includes(Number(code)) ||
    /token|登录|授权|未登录|801007|900005|900006/i.test(String((error && error.message) || error))
  );
}

function canonicalize(data = {}) {
  return Object.keys(data || {})
    .sort()
    .map((key) => {
      let value = data[key];
      if (Array.isArray(value)) {
        let text = '[';
        if (!value.length) text += ']';
        value.forEach((item, index) => {
          if (Array.isArray(item)) text += JSON.stringify(item);
          else if (typeof item === 'object' && item !== null) text += '{' + canonicalize(item) + '}';
          else text += item;
          text += index < value.length - 1 ? ',' : ']';
        });
        value = text;
      } else if (typeof value === 'object' && value !== null) {
        value = '{' + canonicalize(value) + '}';
      }
      return String(value).trim() && String(value) !== 'null' ? key + '=' + value : '';
    })
    .filter(Boolean)
    .join('|');
}

function dxMakeLocalId(length = 32) {
  const chars = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let value = '';
  for (let index = 0; index < length; index += 1) {
    value += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return value;
}

function dxEncrypt(data) {
  const text = JSON.stringify(data) || '';
  let output = '';
  for (let index = 0; index < text.length; ) {
    const first = text.charCodeAt(index++);
    const second = text.charCodeAt(index++);
    const third = text.charCodeAt(index++);
    const a = first >> 2;
    const b = ((first & 3) << 4) | (second >> 4);
    let c = ((second & 15) << 2) | (third >> 6);
    let d = third & 63;
    if (Number.isNaN(second)) c = d = 64;
    else if (Number.isNaN(third)) d = 64;
    output +=
      DX_ALPHABET.charAt(a) +
      DX_ALPHABET.charAt(b) +
      DX_ALPHABET.charAt(c) +
      DX_ALPHABET.charAt(d);
  }
  return output;
}

function dxShorten(data = {}) {
  const output = {};
  for (const key in data) output[DX_KEY_MAP[key] ? DX_KEY_MAP[key] : key] = data[key];
  return output;
}

function dxSystemInfo() {
  return {
    brand: 'microsoft',
    model: 'Windows WeChat',
    pixelRatio: 1,
    screenWidth: 414,
    screenHeight: 896,
    windowWidth: 414,
    windowHeight: 896,
    statusBarHeight: 0,
    language: 'zh_CN',
    version: '8.0.58',
    system: 'Windows 10 x64',
    platform: 'windows',
    fontSizeSetting: 16,
    SDKVersion: '3.9.12',
    benchmarkLevel: 1,
    batteryLevel: 100,
  };
}

async function dxCollect(adapter, options = {}) {
  const start = Date.now();
  const data = { networkType: 'wifi', ...dxSystemInfo() };
  if (options.gps) {
    const gps =
      adapter.ctx.env.get('LONGFOR_GPS') ||
      adapter.ctx.env.get('longfor_gps') ||
      '116.397128,39.916527';
    data.gps = gps;
  }
  data.collectTime = Date.now() - start;
  return dxShorten(data);
}

/** 顶象 DXRisk constID（原脚本 MiniDxConstId 的精简移植）。 */
class MiniDxConstId {
  constructor(adapter, options = {}) {
    this.a = adapter;
    this.options = { ...DX_MINI_CONFIG, ...options };
    this.options.appId = this.options.appId || this.options.appKey;
    this.token = '';
    this.lid = '';
    if (!this.options.server || !this.options.appId) throw new Error('missing dx server/appId');
  }

  getLid() {
    if (!this.lid) this.lid = String(Date.now()) + dxMakeLocalId();
    return this.lid;
  }

  mergeOptions(extra = {}) {
    const data = { ...extra };
    ['appId', 'userId', 'openId', 'scene'].forEach((key) => {
      if (this.options[key]) data[key] = encodeURIComponent(this.options[key]);
    });
    data.appKey = data.appId;
    delete data.appId;
    return data;
  }

  async request(param, token = '') {
    const method = param.length > 1024 ? 'POST' : 'GET';
    const options = {
      method,
      url: this.options.server,
      headers: {
        Param: method === 'POST' ? '' : param,
        'If-None-Match': token,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      timeoutMs: 15000,
    };
    if (method === 'POST') {
      options.rawBody = 'Param=' + encodeURIComponent(param).replace(/%20/g, '+');
    } else {
      options.query = { Param: '' };
    }
    const response = await this.a.request(options);
    if (response.status !== 200) {
      throw new Error('dx HTTP ' + response.status + '：' + JSON.stringify(response.data).slice(0, 200));
    }
    return response.data && typeof response.data === 'object' ? response.data : {};
  }

  async detect() {
    const lid = this.getLid();
    const collected = await dxCollect(this.a, this.options);
    const param = dxEncrypt(this.mergeOptions({ lid, ...collected }));
    const data = await this.request(param, '');
    if (Number(data.status) === 2) {
      this.token = data.data;
      return data.data;
    }
    throw new Error('dx status: ' + data.status);
  }

  async generate() {
    const lid = this.getLid();
    const param = dxEncrypt(this.mergeOptions({ lid, cache: !!this.options.cache }));
    const data = await this.request(param, this.token);
    const status = Number(data.status);
    if (status === 1 || status === 2) {
      this.token = data.data;
      return data.data;
    }
    if (status === -4 && data.data) {
      this.lid = data.data;
      return this.detect();
    }
    return this.detect();
  }
}

async function getDxToken(adapter) {
  const manual =
    adapter.ctx.env.get('LONGFOR_DX_TOKEN') || adapter.ctx.env.get('longfor_dx_token');
  if (manual) return manual;
  return new MiniDxConstId(adapter).generate();
}

class LongforTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.lmid = '';
    this.expire = 0;
    this.activityNo = '';
    this.dxToken = '';
    this.pageInfo = {};
  }

  applyToken(data = {}) {
    this.token = data.token || '';
    this.lmid = data.lmid || '';
    this.expire = Number(data.expire || 0);
  }

  uuid() {
    return this.a.ctx.crypto.uuid().replace(/-/g, '');
  }

  miniSign(data) {
    const timestamp = Date.now().toString();
    const body = canonicalize(JSON.parse(JSON.stringify(data || {})));
    const raw = (body ? body + '&' : '') + timestamp + '&' + MINI_SIGN_SECRET;
    return {
      'X-LONGZHU-TimeStamp': timestamp,
      'X-Client-Type': 'microApp',
      'X-LONGZHU-Sign': this.a.ctx.crypto.md5(raw),
    };
  }

  miniHeaders(data = null, member = false) {
    const headers = {
      'User-Agent': USER_AGENT,
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
      'Content-Type': 'application/json',
      lmToken: this.token || '',
      'X-LF-Bucode': BU_CODE,
      'X-LF-App-Version': APP_VERSION,
      'X-LF-RequestId': this.uuid(),
      'X-LF-Channel': CHANNEL,
      'X-LF-Api-Version': API_VERSION,
    };
    if (member) headers['X-Gaia-Api-Key'] = MEMBER_GAIA_KEY;
    if (data) Object.assign(headers, this.miniSign(data));
    return headers;
  }

  taskHeaders(dxToken = '') {
    const headers = {
      'User-Agent': USER_AGENT,
      Referer: 'https://longzhu.longfor.com/longball-homeh5/',
      'Content-Type': 'application/json;charset=UTF-8',
      'X-GAIA-API-KEY': TASK_GAIA_KEY,
      token: this.token,
      'X-LF-UserToken': this.token,
      'X-LF-Channel': CHANNEL,
      'X-LF-Bu-Code': BU_CODE,
    };
    if (dxToken) {
      headers['X-LF-DXRisk-Token'] = dxToken;
      headers['X-LF-DXRisk-Source'] = '3';
      headers['X-LF-DXRisk-Captcha-Token'] = '';
    }
    return headers;
  }

  async miniPost(url, data, member = false) {
    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        url,
        headers: this.miniHeaders(data, member),
        body: data,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }
    if (response.status !== 200) {
      throw new ApiError(
        'HTTP ' + response.status + '：' + JSON.stringify(response.data).slice(0, 200),
        undefined,
        response.status,
      );
    }
    const result = response.data || {};
    if (!ok(result.code)) {
      const error = new ApiError(
        result.msg || result.message || JSON.stringify(result).slice(0, 200),
        result.code,
        response.status,
      );
      if (tokenError(error)) throw new SessionExpiredError(error.message);
      throw error;
    }
    return result.data;
  }

  async taskPost(pathname, data, dxToken = '') {
    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        url: TASK_HOST + pathname,
        headers: this.taskHeaders(dxToken),
        body: data,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }
    if (response.status !== 200) {
      throw new ApiError(
        'HTTP ' + response.status + '：' + JSON.stringify(response.data).slice(0, 200),
        undefined,
        response.status,
      );
    }
    return response.data || {};
  }

  async loadCachedToken() {
    const cached = await this.a.cacheGet('auth', null);
    if (!cached || !cached.token) return false;
    if (cached.expireAt && Number(cached.expireAt) < Date.now() + 60000) return false;
    this.token = String(cached.token);
    this.lmid = String(cached.lmid || '');
    this.expire = 0;
    return true;
  }

  async saveToken() {
    if (!this.token) return;
    await this.a.cacheSet(
      'auth',
      {
        token: this.token,
        lmid: this.lmid,
        expireAt: this.expire ? Date.now() + this.expire * 1000 : 0,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearToken() {
    this.token = '';
    this.lmid = '';
    this.expire = 0;
    this.activityNo = '';
    await this.a.cacheDelete('auth');
  }

  async getLoginCode() {
    return this.a.getCode({ appId: MINI_APP_ID });
  }

  async loginByWxCode() {
    const checkData = {
      appId: MINI_APP_ID,
      thirdType: 'WX_APPLET',
      fingerprint: '',
      authCode: await this.getLoginCode(),
    };
    const check = await this.miniPost(
      BASE_HOST + '/mine/' + API_VERSION + '/publicApi/login/checkLoginType',
      checkData,
    );
    const loginData = {
      appId: MINI_APP_ID,
      authCode: await this.getLoginCode(),
      isNew: false,
      thirdType: 'WX_APPLET',
      fingerprint: '',
      ticket: (check && check.ticket) || '',
    };
    const login = await this.miniPost(
      BASE_HOST + '/mine/' + API_VERSION + '/publicApi/login/loginByMiniApp',
      loginData,
    );
    this.applyToken(login || {});
    if (!this.token) {
      throw new RegistrationRequiredError('登录响应未返回 token，请先在龙湖天街小程序登录/注册');
    }
    await this.saveToken();
    this.a.ctx.log.info('登录成功：token=' + shortValue(this.token));
  }

  findActivityNo(payload) {
    return (JSON.stringify(payload || {}).match(/activity_no=([0-9]+)/) || [])[1] || '';
  }

  async getPageConfig() {
    const data = await this.miniPost(
      MEMBER_HOST + '/api/bff/pages/' + API_VERSION + '/publicApi/v1/pageConfig',
      { pageCode: 'C2mine' },
      true,
    );
    this.activityNo = this.findActivityNo(data);
    return data;
  }

  async checkToken() {
    try {
      await this.getPageConfig();
      return true;
    } catch (error) {
      this.a.ctx.log.warn('校验缓存 token 失败：' + (error.message || error));
      return false;
    }
  }

  async getPageInfo() {
    const result = await this.taskPost('/openapi/task/v1/signature/page-info', {
      activity_no: this.activityNo,
    });
    if (!ok(result.code)) {
      const error = new ApiError(
        result.message || result.msg || JSON.stringify(result).slice(0, 200),
        result.code,
      );
      if (tokenError(error)) throw new SessionExpiredError(error.message);
      throw error;
    }
    this.pageInfo = result.data || {};
    return this.pageInfo;
  }

  todaySigned(pageInfo) {
    const today = Array.isArray(pageInfo && pageInfo.seven_days_signs)
      ? pageInfo.seven_days_signs[0]
      : {};
    return Number(today && today.sign_status) === 20;
  }

  rewardText(rewards = []) {
    if (!Array.isArray(rewards)) return '';
    return rewards
      .map((item) => {
        const num = (item && (item.reward_num || item.num || item.amount)) || '';
        const name =
          (item && (item.reward_name || item.reward_type_name || item.unit)) || '';
        return num ? name + num : '';
      })
      .filter(Boolean)
      .join(',');
  }

  async signIn() {
    if (!this.activityNo) await this.getPageConfig();
    if (!this.activityNo) {
      throw new ApiError('未在会员页配置中找到签到 activity_no');
    }

    const pageInfo = await this.getPageInfo();
    this.a.ctx.log.info(
      '签到活动：' +
        (pageInfo.task_name || '签到') +
        '，今日' +
        (this.todaySigned(pageInfo) ? '已签到' : '未签到'),
    );
    if (this.todaySigned(pageInfo)) {
      return { alreadyDone: true, message: '今日已签到', pageInfo };
    }

    if (!this.dxToken) {
      try {
        this.dxToken = await getDxToken(this.a);
      } catch (error) {
        this.a.ctx.log.warn('风控指纹获取失败，直接尝试签到：' + (error.message || error));
      }
    }
    this.a.ctx.log.info('风控指纹' + (this.dxToken ? '获取成功' : '获取失败，直接尝试'));

    const result = await this.taskPost(
      '/openapi/task/v1/signature/clock',
      { activity_no: this.activityNo },
      this.dxToken || '',
    );
    if (!ok(result.code)) {
      const error = new ApiError(
        result.message || result.msg || JSON.stringify(result).slice(0, 200),
        result.code,
      );
      if (tokenError(error)) throw new SessionExpiredError(error.message);
      throw error;
    }
    const reward = this.rewardText(result.data && result.data.reward_info);
    return {
      alreadyDone: false,
      message: '签到成功' + (reward ? '：' + reward : ''),
      pageInfo,
      data: result.data,
    };
  }

  async queryBalance() {
    try {
      let response;
      try {
        response = await this.a.request({
          method: 'GET',
          url: MEMBER_HOST + '/api/bff/pages/' + API_VERSION + '/v2/user-lz-balance',
          headers: this.miniHeaders(null, true),
          timeoutMs: 20000,
        });
      } catch (error) {
        this.a.ctx.log.warn('查询珑珠余额失败：' + (error.message || error));
        return null;
      }
      const result = response.data || {};
      if (response.status !== 200 || !ok(result.code)) {
        this.a.ctx.log.warn(
          '查询珑珠余额失败：HTTP ' +
            response.status +
            ' ' +
            (result.msg || result.message || ''),
        );
        return null;
      }
      const balance = numeric(result.data && result.data.balance);
      if (balance !== null) this.a.ctx.log.info('珑珠余额：' + balance);
      return balance;
    } catch (error) {
      this.a.ctx.log.warn('查询珑珠余额异常：' + (error.message || error));
      return null;
    }
  }

  async runOnce() {
    await this.loginIfNeeded();
    const sign = await this.signIn();
    const balance = await this.queryBalance();
    return { ...sign, balance };
  }

  async loginIfNeeded() {
    const cached = await this.loadCachedToken();
    if (cached) {
      this.a.ctx.log.info('使用缓存 token：' + shortValue(this.token));
      const valid = await this.checkToken();
      if (!valid) {
        this.a.ctx.log.info('缓存 token 失效，重新登录');
        await this.clearToken();
      }
    }
    if (!this.token) await this.loginByWxCode();
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new LongforTask(adapter);

    let result;
    try {
      result = await task.runOnce();
    } catch (error) {
      if (error instanceof RegistrationRequiredError) {
        throw ctx.manualRequired(error.message, { details: { action: 'register' } });
      }
      if (!(error instanceof SessionExpiredError) && !tokenError(error)) throw error;

      ctx.log.info('登录态失效，重新登录后重试一次');
      await task.clearToken();
      try {
        await task.loginByWxCode();
        result = await task.runOnce();
      } catch (retryError) {
        if (retryError instanceof RegistrationRequiredError) {
          throw ctx.manualRequired(retryError.message, { details: { action: 'register' } });
        }
        if (retryError instanceof SessionExpiredError || tokenError(retryError)) {
          throw ctx.authExpired('登录态失效：' + (retryError.message || 'token 已过期'));
        }
        throw retryError;
      }
    }

    const balance = typeof result.balance === 'number' ? result.balance : null;
    if (balance !== null) {
      await ctx.points.sync({
        balance,
        estimated: false,
        rulesText: '龙湖天街珑珠余额，签到奖励以小程序页面为准',
      });
    }

    return {
      ok: true,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: balance === null ? undefined : { pointsAfter: balance },
      data: {
        balance,
        activityNo: task.activityNo,
        taskName: (result.pageInfo && result.pageInfo.task_name) || '',
        signData: result.data,
      },
    };
  },
  LongforTask,
  __test: { canonicalize, dxEncrypt, dxShorten, ok, tokenError },
};
