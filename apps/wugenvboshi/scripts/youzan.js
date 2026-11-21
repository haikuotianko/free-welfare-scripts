'use strict';

/**
 * 有赞小程序「登录 + 积分 + 签到」公共流程。
 *
 * 迁移自青龙脚本 lib/youzan-checkin.js，改用平台 adapter：
 *   - adapter.getCode({ appId }) 取 wx.login code
 *   - adapter.request() 走 ctx.http 白名单（h5.youzan.com）
 *   - adapter.cacheGet/cacheSet 按账号缓存 accessToken/sessionId
 *
 * 接口：
 *   POST https://h5.youzan.com/wscshop/weapp/authorize.json
 *        { appId, clientId, clientSecret, grantType:"yz_union", code }
 *        -> code=0，data 里有 accessToken/sessionId 等
 *   GET  /wscump/integral/user_points.json          积分
 *   GET  /wscump/checkin/show_checkin_page_v2.json  签到活动
 *   GET  /wscump/checkin/checkinV2.json?checkinId=  签到
 *
 * 所有请求都带 app_id、kdt_id、access_token 查询参数，以及 Extra-Data 头。
 * 业务成功码统一是 code=0。
 */

const API_BASE = 'https://h5.youzan.com';
const CLIENT_ID = '4d65249d377b2c3ed8';
const CLIENT_SECRET = '1cdc05151d64f3a4a6ebd0e9de64422a';
const GRANT_TYPE = 'yz_union';
const CACHE_KEY = 'auth';
const CACHE_TTL_SECONDS = 7 * 86400;
const REQUEST_TIMEOUT_MS = 15000;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) MicroMessenger/3.9.12 MiniProgramEnv/Windows ' +
  'WindowsWechat/WMPF';

/**
 * Extra-Data 请求头，有赞用它识别小程序会话。
 *
 * @param {{userVersion: string}} config 配置
 * @param {string} sessionId 会话 ID
 * @returns {string} JSON 字符串
 */
function buildExtraData(config, sessionId) {
  return JSON.stringify({
    is_weapp: 1,
    sid: sessionId || '',
    version: config.userVersion,
    client: 'weapp',
    bizEnv: 'wsc',
  });
}

/**
 * 从积分响应里取第一个可用数值。
 *
 * @param {object} data 响应 data
 * @returns {number|string} 积分
 */
function pointsOf(data) {
  const value = data || {};
  const points = value.current_points ?? value.real_points ?? value.total_points;
  return points === undefined || points === null ? '未知' : points;
}

/**
 * 把积分响应转成数字，拿不到有效数值时返回 null。
 *
 * @param {object} data 响应 data
 * @returns {number|null} 积分余额
 */
function numericPoints(data) {
  const value = data || {};
  const points = value.current_points ?? value.real_points ?? value.total_points;
  if (points === undefined || points === null || points === '') return null;
  const number = typeof points === 'number' ? points : Number(points);
  return Number.isFinite(number) ? number : null;
}

/**
 * 把签到奖励列表拼成一行文本。
 *
 * @param {object} data checkinV2 的 data
 * @returns {string} 奖励文本
 */
function awardText(data) {
  const list = data && Array.isArray(data.list) ? data.list : [];
  return list
    .map((item) => {
      const info = item && item.infos ? item.infos : {};
      return info.title || info.desc || '';
    })
    .filter(Boolean)
    .join(', ');
}

/**
 * 判断错误信息是不是「今天已经签过」。
 *
 * @param {string} message 错误信息
 * @returns {boolean} 是否已签到
 */
function isDuplicate(message) {
  return /已签到|已经签到|重复|今日.*签|参与次数/.test(String(message || ''));
}

/**
 * 单个账号的有赞签到任务。
 */
class YouzanTask {
  /**
   * @param {object} adapter 平台 legacy adapter
   * @param {{appId: string, kdtId: string, userVersion: string, refererVersion: string}} config 配置
   */
  constructor(adapter, config) {
    this.a = adapter;
    this.config = config;
    this.token = {};
    this.checkinId = '';
  }

  /**
   * access_token。
   *
   * @returns {string} token
   */
  get accessToken() {
    return this.token.accessToken || this.token.access_token || '';
  }

  /**
   * sessionId。
   *
   * @returns {string} session id
   */
  get sessionId() {
    return this.token.sessionId || this.token.session_id || '';
  }

  /**
   * 拼查询参数。
   *
   * @param {object} [query] 额外查询参数
   * @returns {object} 查询参数
   */
  buildQuery(query) {
    const params = {
      store_id: '',
      app_id: this.config.appId,
      kdt_id: this.config.kdtId,
      access_token: this.accessToken,
    };
    return Object.assign(params, query || {});
  }

  /**
   * 请求有赞接口，成功码 0。
   *
   * @param {{method?: string, apiPath: string, query?: object, data?: object, skipToken?: boolean}} options
   * @returns {Promise<object>} data
   */
  async request(options) {
    const method = String(options.method || 'GET').toUpperCase();
    const oldToken = this.token;
    if (options.skipToken) this.token = {};

    try {
      const headers = {
        'User-Agent': USER_AGENT,
        Referer:
          'https://servicewechat.com/' +
          this.config.appId +
          '/' +
          this.config.refererVersion +
          '/page-frame.html',
        'Extra-Data': buildExtraData(this.config, this.sessionId),
        Accept: 'application/json, text/plain, */*',
      };
      if (method !== 'GET') {
        headers['Content-Type'] = 'application/json';
      }

      const response = await this.a.request({
        method,
        url: API_BASE + '/' + String(options.apiPath).replace(/^\/+/, ''),
        query: this.buildQuery(options.query),
        headers,
        body: method === 'GET' ? undefined : options.data || {},
        responseType: 'json',
        timeoutMs: REQUEST_TIMEOUT_MS,
      });

      const result = response.data;
      if (result === undefined) {
        throw new Error('接口返回非 JSON（HTTP ' + response.status + '）');
      }
      if (!response.ok) {
        throw new Error('HTTP ' + response.status);
      }
      if (!result || result.code !== 0) {
        const error = new Error(
          (result && (result.msg || result.message)) ||
            '接口错误：' + JSON.stringify(result).slice(0, 200)
        );
        error.code = result && result.code;
        throw error;
      }
      return result.data;
    } finally {
      if (options.skipToken) this.token = oldToken;
    }
  }

  /**
   * 缓存登录返回的 token 对象。
   *
   * @returns {Promise<void>}
   */
  async saveToken() {
    if (!this.accessToken) return;
    await this.a.cacheSet(
      CACHE_KEY,
      Object.assign({}, this.token, { updatedAt: new Date().toISOString() }),
      CACHE_TTL_SECONDS
    );
  }

  /**
   * 删除缓存。
   *
   * @returns {Promise<void>}
   */
  async removeToken() {
    await this.a.cacheDelete(CACHE_KEY);
    this.token = {};
  }

  /**
   * 用 YYB code 登录有赞。
   *
   * @returns {Promise<void>}
   */
  async login() {
    const code = await this.a.getCode({ appId: this.config.appId });
    const data = await this.request({
      method: 'POST',
      apiPath: 'wscshop/weapp/authorize.json',
      skipToken: true,
      data: {
        appId: this.config.appId,
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        grantType: GRANT_TYPE,
        code,
      },
    });

    this.token = data && typeof data === 'object' ? data : {};
    if (!this.accessToken) throw new Error('登录未返回 accessToken');
    await this.saveToken();
    this.a.ctx.log.info('登录成功');
  }

  /**
   * 查积分，同时用来校验缓存 token。
   *
   * @param {string} [label] 日志标签
   * @returns {Promise<object>} 积分数据
   */
  async getPoints(label) {
    const data = await this.request({
      apiPath: 'wscump/integral/user_points.json',
    });
    this.a.ctx.log.info((label || '积分') + '：' + pointsOf(data) + ' 积分');
    return data;
  }

  /**
   * 查签到活动。
   *
   * @returns {Promise<object>} 活动数据
   */
  async getCheckinInfo() {
    const data = await this.request({
      apiPath: 'wscump/checkin/show_checkin_page_v2.json',
    });
    this.checkinId = (data && (data.checkinId || data.checkin_id)) || '';
    if (!this.checkinId) {
      this.a.ctx.log.warn('未获取到签到活动，跳过');
    }
    return data || {};
  }

  /**
   * 签到。
   *
   * @returns {Promise<{ok: boolean, message: string, alreadyDone?: boolean}>} 结果
   */
  async checkin() {
    if (!this.checkinId) {
      return { ok: false, message: '未获取到签到活动' };
    }

    try {
      const data = await this.request({
        apiPath: 'wscump/checkin/checkinV2.json',
        query: { checkinId: this.checkinId },
      });
      const award = awardText(data);
      return {
        ok: true,
        alreadyDone: false,
        message:
          '签到成功' +
          (data && data.desc ? '：' + data.desc : '') +
          (award ? '，奖励：' + award : ''),
      };
    } catch (error) {
      if (isDuplicate(error.message)) {
        return { ok: true, alreadyDone: true, message: '今日已签到' };
      }
      throw error;
    }
  }

  /**
   * 优先缓存 token；失效时重新登录。
   *
   * @returns {Promise<object>} 结果
   */
  async run() {
    const cached = await this.a.cacheGet(CACHE_KEY, {});
    if (
      cached &&
      typeof cached === 'object' &&
      (cached.accessToken || cached.access_token)
    ) {
      this.token = cached;
      try {
        await this.getPoints('缓存校验');
        this.a.ctx.log.info('使用缓存 token');
      } catch (error) {
        this.a.ctx.log.warn('缓存 token 失效，重新登录');
        await this.removeToken();
      }
    }

    if (!this.accessToken) await this.login();

    const before = await this.getPoints('签到前');
    await this.getCheckinInfo();
    const result = await this.checkin();
    let after = null;
    if (result.ok) {
      after = await this.getPoints('签到后').catch(() => null);
    }

    return Object.assign({}, result, {
      pointsBefore: numericPoints(before),
      pointsAfter: numericPoints(after),
    });
  }
}

/**
 * 运行一个店铺的签到任务（单账号）。
 *
 * @param {object} adapter 平台 legacy adapter
 * @param {{name: string, appId: string, kdtId: string, userVersion: string,
 *          refererVersion: string}} config 配置
 * @returns {Promise<object>} 签到结果和积分
 */
async function runYouzanCheckin(adapter, config) {
  const task = new YouzanTask(adapter, config);
  return task.run();
}

/**
 * 只查询有赞积分，供独立 points.js 使用。
 *
 * @param {object} adapter 平台 legacy adapter
 * @param {{appId: string, kdtId: string, userVersion: string,
 *          refererVersion: string}} config 配置
 * @returns {Promise<{balance: number, raw: object}>} 积分
 */
async function runYouzanPoints(adapter, config) {
  const task = new YouzanTask(adapter, config);
  const cached = await adapter.cacheGet(CACHE_KEY, {});
  if (
    cached &&
    typeof cached === 'object' &&
    (cached.accessToken || cached.access_token)
  ) {
    task.token = cached;
    try {
      await task.getPoints('缓存校验');
      adapter.ctx.log.info('使用缓存 token');
    } catch (error) {
      adapter.ctx.log.warn('缓存 token 失效，重新登录');
      await task.removeToken();
    }
  }

  if (!task.accessToken) await task.login();
  const data = await task.getPoints('当前');
  const balance = numericPoints(data);
  if (balance === null) throw new Error('积分接口未返回可用余额');
  return { balance, raw: data || {} };
}

module.exports = {
  runYouzanCheckin,
  runYouzanPoints,
  __test: {
    buildExtraData,
    pointsOf,
    numericPoints,
    awardText,
    isDuplicate,
  },
};
