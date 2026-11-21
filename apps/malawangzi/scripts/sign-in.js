'use strict';

/**
 * 麻辣王子（malawangzi）每日签到。
 *
 * 只接入签到接口：
 *   - GET  /index?platShopId=<appId>&jsCode=<code>   微信 code 登录
 *   - POST /activity/access?id=<activityId>          进入活动（小程序原逻辑）
 *   - GET  /activity/info/<activityId>               签到状态
 *   - GET  /sign/<activityId>                        签到
 *
 * 请求头：X-TENANT、X-PLATSHOPID、X-UNIONID、X-UID、X-TX、X-TOKEN、X-CP。
 * 默认签到活动：签到领福利（activityId=7475），可用应用环境变量 activityId 覆盖。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxe8189d7d692db172';
const API_BASE = 'https://ual.shuyun.com/wmc-interact-c/1.3';
const DEFAULT_ACTIVITY_ID = 7475;
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI ' +
  'MiniProgramEnv/Windows WindowsWechat/WMPF WindowsWechat(0x63090a13) ' +
  'UnifiedPCWindowsWechat(0xf254173b) XWEB/19027';

class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

function short(value, max = 300) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? text.slice(0, max) + '...' : text;
}

function isOk(res) {
  return Boolean(res && String(res.code) === '0');
}

function messageOf(res) {
  return String((res && (res.msg || res.message)) || '').trim();
}

function isAuthMessage(text) {
  return /401|403|token|登录|未登录|失效|过期|重新登录|授权/i.test(String(text || ''));
}

function isAlreadyDoneMessage(text) {
  return /已签|已经签|签到过|重复|已完成|今日已/i.test(String(text || ''));
}

function rewardText(data) {
  const list = data && Array.isArray(data.receiveList) ? data.receiveList : [];
  const rewards = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const name = String(item.awardName || item.benefitName || item.name || '').trim();
    if (!name) continue;
    const quantity = Number(item.quantity || item.amount || 0);
    rewards.push(quantity > 0 && quantity !== 1 ? name + '×' + quantity : name);
  }
  return rewards.join('、');
}

class MalawangziTask {
  constructor(adapter, activityId) {
    this.a = adapter;
    this.activityId = Number(activityId) || DEFAULT_ACTIVITY_ID;
    this.loginData = null;
  }

  headers() {
    const data = this.loginData || {};
    return {
      'Content-Type': 'application/json',
      'X-TENANT': String(data.tenantId || ''),
      'X-PLATSHOPID': String(data.platShopId || ''),
      'X-UNIONID': String(data.unionId || ''),
      'X-UID': String(data.uid || ''),
      'X-TX': String(data.tx || ''),
      'X-TOKEN': String(data.token || ''),
      'X-CP': '',
      'User-Agent': USER_AGENT,
    };
  }

  async request(apiPath, options = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    let response;
    try {
      response = await this.a.request({
        method,
        url: API_BASE + apiPath,
        headers: options.auth === false ? { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT } : this.headers(),
        query: options.query,
        body: method === 'GET' ? undefined : options.body || {},
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    const result = response.data;
    if (response.status !== 200 || typeof result === 'string') {
      throw new ApiError('HTTP ' + response.status + '：' + short(result || response.text), undefined, response.status);
    }
    if (!result || typeof result !== 'object') {
      throw new ApiError('响应格式异常：' + short(result));
    }
    return result;
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (!cached || !cached.token) return false;
    this.loginData = {
      tenantId: String(cached.tenantId || ''),
      platShopId: String(cached.platShopId || ''),
      unionId: String(cached.unionId || ''),
      uid: String(cached.uid || ''),
      tx: cached.tx,
      token: String(cached.token),
    };
    return true;
  }

  async saveCache() {
    if (!this.loginData || !this.loginData.token) return;
    await this.a.cacheSet(
      'auth',
      { ...this.loginData, updatedAt: new Date().toISOString() },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.loginData = null;
    await this.a.cacheDelete('auth');
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const res = await this.request('/index', {
      auth: false,
      query: { platShopId: MINI_APP_ID, jsCode: code },
    });
    if (!isOk(res)) {
      throw new ApiError('登录失败：' + (messageOf(res) || '未知错误'), res.code);
    }

    const data = res.data && typeof res.data === 'object' ? res.data : {};
    this.loginData = {
      tenantId: String(data.tenantId || ''),
      platShopId: String(data.platShopId || ''),
      unionId: String(data.unionId || ''),
      uid: String(data.uid || ''),
      tx: data.tx,
      token: String(data.token || ''),
    };
    if (!this.loginData.token) throw new ApiError('登录响应未返回 token：' + short(res));

    await this.saveCache();
    this.a.ctx.log.info(
      '登录成功' +
        (this.loginData.uid
          ? '：' + this.loginData.uid.replace(/^(.{4}).*(.{4})$/, '$1***$2')
          : ''),
    );
  }

  async signInfo() {
    await this.request('/activity/access', {
      method: 'POST',
      query: { id: this.activityId },
      body: {},
    }).catch(() => undefined);

    const res = await this.request('/activity/info/' + this.activityId);
    if (!isOk(res)) {
      const message = messageOf(res) || '签到活动查询失败';
      if (isAuthMessage(message)) throw new SessionExpiredError(message);
      throw new ApiError(message, res.code);
    }
    const data = res.data && typeof res.data === 'object' ? res.data : {};
    if (!data.typeInfo) throw new ApiError('签到活动未返回 typeInfo：' + short(res));
    return data;
  }

  async sign() {
    const res = await this.request('/sign/' + this.activityId);
    if (!isOk(res)) {
      const message = messageOf(res) || '签到失败';
      if (isAlreadyDoneMessage(message)) {
        return { alreadyDone: true, message: '今日已签到（' + message + '）' };
      }
      if (isAuthMessage(message)) throw new SessionExpiredError(message);
      throw new ApiError(message, res.code);
    }

    const data = res.data && typeof res.data === 'object' ? res.data : {};
    const rewards = rewardText(data);
    return {
      alreadyDone: false,
      message: rewards ? '签到成功：' + rewards : '签到成功',
      data,
    };
  }

  async execute() {
    const info = await this.signInfo();
    const typeInfo = info.typeInfo || {};
    if (Number(typeInfo.signed) === 1 || Number(typeInfo.signFlag) === 1) {
      return { alreadyDone: true, message: '今日已签到' };
    }
    return this.sign();
  }

  async run() {
    const cached = await this.loadCache();
    if (cached) this.a.ctx.log.info('使用缓存 token');

    if (!this.loginData) await this.login();

    try {
      return await this.execute();
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) throw error;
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
    const activityId = ctx.env.getNumber('activityId', DEFAULT_ACTIVITY_ID);
    const task = new MalawangziTask(adapter, activityId);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    return {
      ok: true,
      message: result.message,
      alreadyDone: result.alreadyDone,
      data: result.data ? { reward: short(result.data, 300) } : undefined,
    };
  },
  MalawangziTask,
  __test: { isOk, messageOf, isAuthMessage, isAlreadyDoneMessage, rewardText },
};
