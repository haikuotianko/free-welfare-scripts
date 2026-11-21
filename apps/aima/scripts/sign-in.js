'use strict';

/**
 * 爱玛会员俱乐部每日签到。
 *
 * 迁移自青龙脚本 aima.js：
 *   - 登录响应头 set-access-token 作为 token
 *   - 请求头保留 md5 签名
 *   - 活动 ID、签到状态、签到接口路径不变
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx2dcfb409fd5ddfb4';
const BASE_URL = 'https://scrm.aimatech.com';
const WXCLIENT_URL = BASE_URL + '/aima/wxclient';
const APP_ID = 'scrm';
const USER_AGENT =
  'Mozilla/5.0 (Linux; Android 15; 23013RK75C Build/AQ3A.250226.002; wv) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/142.0.7444.173 ' +
  'Mobile Safari/537.36 XWEB/1420229 MMWEBSDK/20251101 MMWEBID/6369 ' +
  'MicroMessenger/8.0.67.3000(0x28004333) WeChat/arm64 Weixin NetType/WIFI ' +
  'Language/zh_CN ABI/arm64 MiniProgramEnv/android';
const CACHE_TTL_SECONDS = 7 * 86400;

/**
 * 从活动列表响应里取第一个活动 ID。
 *
 * @param {object} result locations:search 响应
 * @returns {string} activityId
 */
function activityIdOf(result) {
  const list =
    result && result.content && Array.isArray(result.content) ? result.content : [];
  return list.length && list[0].activityId ? String(list[0].activityId) : '';
}

/**
 * 解释签到结果。
 *
 * @param {object} data sign:join 响应
 * @returns {{ok: boolean, message: string, point: number}} 结果
 */
function interpretSignResult(data) {
  if (data && data.code === 200) {
    const content = data.content && typeof data.content === 'object' ? data.content : {};
    const point = Number(content.point || content.points || 0);
    return {
      ok: true,
      message: '签到成功' + (point ? '，获得 ' + point + ' 积分' : ''),
      point: Number.isFinite(point) ? point : 0,
    };
  }
  return {
    ok: false,
    message: '签到失败：' + ((data && (data.message || data.msg)) || '未知错误'),
    point: 0,
  };
}

class AimaTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
  }

  /**
   * 计算请求签名。
   *
   * @param {string} token access token
   * @param {string} timestamp 毫秒时间戳
   * @param {string} traceLogId 请求 ID
   * @returns {string} md5
   */
  buildSign(token, timestamp, traceLogId) {
    const signToken = token ? token.substring(50, 80) : '';
    const text =
      'App-Id' +
      APP_ID +
      'Time-Stamp' +
      timestamp +
      'TraceLog-Id' +
      traceLogId +
      'Access-Token' +
      signToken +
      'AimaScrm321_^';
    return this.a.ctx.crypto.md5(text).toLowerCase();
  }

  /**
   * 构造请求头。
   *
   * @param {string} token access token
   * @returns {object} 请求头
   */
  buildHeaders(token) {
    const timestamp = Date.now().toString();
    const traceLogId = this.a.ctx.crypto.uuid();
    return {
      'App-Id': APP_ID,
      'Time-Stamp': timestamp,
      'TraceLog-Id': traceLogId,
      'Access-Token': token || '',
      Sign: this.buildSign(token, timestamp, traceLogId),
      'content-type': 'application/json',
      charset: 'utf-8',
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/223/page-frame.html',
      'User-Agent': USER_AGENT,
    };
  }

  /**
   * 发请求，并从响应头取新 token。
   *
   * @param {{method?: string, url: string, body?: object, token?: string}} options
   * @returns {Promise<{status: number, data: object, token: string}>} 响应
   */
  async request(options) {
    const method = String(options.method || 'GET').toUpperCase();
    const response = await this.a.request({
      method,
      url: options.url,
      headers: this.buildHeaders(options.token || ''),
      body: method === 'GET' || !options.body ? undefined : options.body,
      timeoutMs: 15000,
    });
    let data = response.data;
    if (data === undefined) {
      if (response.text && response.text.trim()) {
        throw new Error('接口返回非 JSON（HTTP ' + response.status + '）');
      }
      data = {};
    }
    return {
      status: response.status,
      data: data || {},
      token: String(
        response.headers['set-access-token'] ||
          response.headers['Set-Access-Token'] ||
          '',
      ),
    };
  }

  /**
   * 保存登录返回的新 token。
   *
   * @param {string} token 新 token
   * @returns {Promise<void>}
   */
  async saveToken(token) {
    if (!token) return;
    this.token = token;
    await this.a.cacheSet(
      'auth',
      { token, updatedAt: new Date().toISOString() },
      CACHE_TTL_SECONDS,
    );
  }

  /**
   * 用 code 登录。
   *
   * @returns {Promise<void>}
   */
  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const result = await this.request({
      method: 'POST',
      url: WXCLIENT_URL + '/user/members:login',
      body: { code },
    });

    const payload = result.data || {};
    if (result.status !== 200 || payload.code !== 200 || !result.token) {
      throw new Error('登录失败：HTTP ' + result.status + ' ' + JSON.stringify(payload));
    }
    await this.saveToken(result.token);
    this.a.ctx.log.info('登录成功');
  }

  /**
   * 校验 token。
   *
   * @returns {Promise<boolean>} 是否有效
   */
  async validate() {
    const result = await this.request({
      url: WXCLIENT_URL + '/member/IndexInfo',
      token: this.token,
    });
    if (result.token) await this.saveToken(result.token);
    return result.status === 200 && (result.data || {}).code === 200;
  }

  /**
   * 查活动 ID。
   *
   * @returns {Promise<string>} activityId
   */
  async findActivity() {
    const result = await this.request({
      method: 'POST',
      url: WXCLIENT_URL + '/mkt/activities/locations:search',
      token: this.token,
      body: { locations: [0, 1, 2] },
    });
    if (result.token) await this.saveToken(result.token);
    if (result.status !== 200 || (result.data || {}).code !== 200) {
      throw new Error('查询活动失败：HTTP ' + result.status);
    }
    return activityIdOf(result.data);
  }

  /**
   * 查签到状态。
   *
   * @param {string} activityId 活动 ID
   * @returns {Promise<number>} signStatus
   */
  async signStatus(activityId) {
    const result = await this.request({
      method: 'POST',
      url: WXCLIENT_URL + '/mkt/activities/sign:search',
      token: this.token,
      body: { activityId },
    });
    if (result.token) await this.saveToken(result.token);
    if (result.status !== 200 || (result.data || {}).code !== 200) {
      throw new Error('查询签到状态失败：HTTP ' + result.status);
    }
    return Number(((result.data || {}).content || {}).signStatus || 0);
  }

  /**
   * 签到。
   *
   * @param {string} activityId 活动 ID
   * @returns {Promise<{ok: boolean, message: string, point: number}>} 结果
   */
  async join(activityId) {
    const result = await this.request({
      method: 'POST',
      url: WXCLIENT_URL + '/mkt/activities/sign:join',
      token: this.token,
      body: { activityId, activitySceneId: null },
    });
    if (result.token) await this.saveToken(result.token);
    if (result.status !== 200) {
      throw new Error('签到失败：HTTP ' + result.status);
    }
    return interpretSignResult(result.data);
  }

  /**
   * 执行：缓存 token → 活动 → 状态 → 签到。
   *
   * @returns {Promise<object>} 结果
   */
  async run() {
    const cached = await this.a.cacheGet('auth', {});
    if (cached && cached.token) {
      this.token = String(cached.token);
      this.a.ctx.log.info('使用缓存 token');
      if (!(await this.validate())) {
        this.a.ctx.log.info('缓存 token 失效，重新登录');
        this.token = '';
      }
    }

    if (!this.token) await this.login();

    const activityId = await this.findActivity();
    if (!activityId) {
      return { ok: false, message: '未找到签到活动，可能活动已结束' };
    }

    if ((await this.signStatus(activityId)) === 1) {
      return { ok: true, alreadyDone: true, message: '今日已签到', activityId };
    }

    const outcome = await this.join(activityId);
    return { ...outcome, alreadyDone: false, activityId };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new AimaTask(adapter);
    const result = await task.run();

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics:
        typeof result.point === 'number' && result.point > 0
          ? { earned: result.point }
          : undefined,
      data: { activityId: result.activityId },
    };
  },
  __test: { activityIdOf, interpretSignResult },
};
