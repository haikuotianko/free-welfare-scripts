'use strict';

/**
 * 铛铛一下（旧衣回收）小程序签到。
 *
 * 迁移自青龙脚本 ddyx.js：
 *   - GET /wechat/login?code=<code>&channelId=154 用 code 换 token，token 放请求头 token
 *   - GET /api/v2/sign_join 每日签到，业务码 code=0 成功
 *   - GET /api/v2/get_sign_list 读取签到天数（解包补充，失败只告警，不影响签到）
 *   - 该小程序没有积分余额，签到奖励是红包/券，因此不调用 ctx.points.sync
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxe378d2d7636c180e';
const BASE_URL = 'https://vues.dd1x.cn';
const DEFAULT_CHANNEL_ID = '154';
const PAGE_VERSION = '824';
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

/** 登录态失效，需要重新取 code。 */
class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

/** 微信号尚未注册/绑定，需要人工在小程序里处理。 */
class UnregisteredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UnregisteredError';
  }
}

/** 判断响应是否为 token 失效（沿用青龙脚本的 code/文案规则）。 */
function isAuthError(body) {
  const code = Number(body && body.code);
  const message = String((body && (body.msg || body.message)) || '');
  if ([401, 403, 4001, 4003, 10401].includes(code)) return true;
  return /token|登录|未授权|失效|过期|未登录|鉴权|会话|请先登录/i.test(message);
}

/** 判断是否为未注册/未绑定提示。 */
function isUnregistered(message) {
  return /注册|未绑定|绑定|授权|激活|会员|实名/.test(String(message || ''));
}

/** 判断签到接口是否返回“今日已签到”。 */
function isAlreadySigned(message) {
  return /已签|签到过|重复|已完成|已参与|今日/.test(String(message || ''));
}

/** 从登录响应里提取 token；兼容 body / data / data.data / *.user 多层结构。 */
function extractToken(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const keys = ['token', 'accessToken', 'access_token', 'jwt'];
  const layers = [payload];
  const data = payload.data && typeof payload.data === 'object' ? payload.data : null;
  if (data) {
    layers.push(data);
    if (data.user && typeof data.user === 'object') layers.push(data.user);
    if (data.data && typeof data.data === 'object') {
      layers.push(data.data);
      if (data.data.user && typeof data.data.user === 'object') layers.push(data.data.user);
    }
  }
  if (payload.user && typeof payload.user === 'object') layers.push(payload.user);

  for (const layer of layers) {
    if (!layer) continue;
    for (const key of keys) {
      const value = layer[key];
      if (value && String(value) !== 'null' && String(value) !== 'undefined') return String(value);
    }
  }
  return '';
}

class DdyxTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.signDayNum = null;
    this.signListLoaded = false;
    this.channelId = String(adapter.ctx.env.get('DD1X_CHANNEL_ID') || DEFAULT_CHANNEL_ID);
  }

  headers(withToken = false) {
    const headers = {
      'User-Agent': USER_AGENT,
      'Content-Type': 'application/json',
      Accept: '*/*',
      xweb_xhr: '1',
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
      'Accept-Language': 'zh-CN,zh;q=0.9',
    };
    if (withToken && this.token) headers.token = this.token;
    return headers;
  }

  async request({ path, query, withToken = false }) {
    let response;
    try {
      response = await this.a.request({
        method: 'GET',
        url: BASE_URL + path,
        headers: this.headers(withToken),
        query,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    const body = response.data || {};
    if (response.status !== 200) {
      const message = 'HTTP ' + response.status + '：' + JSON.stringify(body).slice(0, 200);
      const error = new ApiError(message, body.code, response.status);
      if (response.status === 401 || response.status === 403 || isAuthError(body)) {
        throw new SessionExpiredError(message);
      }
      throw error;
    }
    return body;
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
      {
        token: this.token,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    this.signListLoaded = false;
    await this.a.cacheDelete('auth');
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const body = await this.request({
      path: '/wechat/login',
      query: { code, channelId: this.channelId },
    });
    this.token = extractToken(body);
    if (!this.token) {
      const message = String(body.msg || body.message || JSON.stringify(body).slice(0, 200));
      if (isUnregistered(message)) {
        throw new UnregisteredError('该微信号还未在铛铛一下注册/绑定：' + message);
      }
      throw new ApiError('登录未返回 token（可能未注册）：' + message, body.code);
    }
    await this.saveCache();
    this.a.ctx.log.info('登录成功');
  }

  async getSignList() {
    const body = await this.request({ path: '/api/v2/get_sign_list', withToken: true });
    if (Number(body.code) !== 0) {
      const message = String(body.msg || body.message || JSON.stringify(body).slice(0, 200));
      const error = new ApiError(message, body.code);
      if (isAuthError(body)) throw new SessionExpiredError(message);
      throw error;
    }

    const data = body.data || {};
    const infos = Array.isArray(data.signDayInfos) ? data.signDayInfos : [];
    this.signDayNum = data.signDayNum === undefined ? null : data.signDayNum;
    const signedDays = infos.filter((item) => item && Number(item.dayStatus) === 1).length;
    this.a.ctx.log.info(
      '签到进度：累计' +
        (this.signDayNum === null ? '未知' : this.signDayNum) +
        '天' +
        (infos.length ? '，已签 ' + signedDays + '/' + infos.length + ' 天' : ''),
    );
    return data;
  }

  /** 签到进度只用于日志，读取失败不阻塞签到。 */
  async safeGetSignList() {
    try {
      await this.getSignList();
      this.signListLoaded = true;
    } catch (error) {
      if (error instanceof SessionExpiredError) throw error;
      this.a.ctx.log.warn('读取签到进度失败，继续签到：' + (error.message || error));
      this.signListLoaded = true;
    }
  }

  async sign() {
    const body = await this.request({ path: '/api/v2/sign_join', withToken: true });
    const message = String(body.msg || body.message || JSON.stringify(body).slice(0, 200));

    if (Number(body.code) === 0) {
      const data = body.data || {};
      const name = data.name || data.title || '';
      return {
        ok: true,
        alreadyDone: false,
        message: '签到成功' + (name ? '：' + name : ''),
        data: { name },
      };
    }
    if (isAlreadySigned(message)) {
      const detail = message && message !== '今日已签到' ? '（' + message + '）' : '';
      return {
        ok: true,
        alreadyDone: true,
        message: '今日已签到' + detail,
      };
    }

    const error = new ApiError(message, body.code);
    if (isAuthError(body)) throw new SessionExpiredError(message);
    if (isUnregistered(message)) throw new UnregisteredError(message);
    return { ok: false, message: '签到失败：' + message, data: { code: body.code } };
  }

  async run() {
    const cached = await this.loadCache();
    if (cached) {
      this.a.ctx.log.info('使用缓存 token');
      try {
        await this.safeGetSignList();
      } catch (error) {
        if (!(error instanceof SessionExpiredError)) throw error;
        this.a.ctx.log.info('缓存 token 失效，重新登录');
        await this.clearCache();
      }
    }

    if (!this.token) await this.login();

    let result;
    try {
      if (!this.signListLoaded) await this.safeGetSignList();
      result = await this.sign();
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) throw error;
      this.a.ctx.log.info('登录态失效，重新登录后重试一次');
      await this.clearCache();
      await this.login();
      await this.safeGetSignList();
      result = await this.sign();
    }

    return {
      ...result,
      data: { ...(result.data || {}), signDayNum: this.signDayNum },
    };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new DdyxTask(adapter);
    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof UnregisteredError) {
        throw ctx.manualRequired(error.message, { details: { action: 'register' } });
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      data: result.data,
    };
  },
  DdyxTask,
  __test: { isAuthError, isAlreadySigned, isUnregistered, extractToken },
};
