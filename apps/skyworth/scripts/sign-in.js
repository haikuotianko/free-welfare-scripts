'use strict';

/**
 * 创维会员中心每日签到。
 *
 * 迁移自青龙脚本 skyworth.js：
 *   - code → ticket → token，token 缓存优先
 *   - 任务签名保留 RSA-SHA256（参数排序、排除 taskCode/snCode）
 *   - 私钥改从站点环境变量 SKYWORTH_RSA_KEY 读取；未配置时只查询不签到
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxff438d3c60c63fb6';
const PACKAGE_VERSION = '371';
const API_BASE = 'https://uc-api.skyallhere.com/miniprogram/api';
const SIGN_TASK_CODES = ['TS00016', 'TS00017'];
const USER_AGENT = 'Mozilla/5.0 MicroMessenger MiniProgramEnv/Windows';
const CACHE_TTL_SECONDS = 7 * 86400;

/**
 * 拼任务签名原文：参数按 key 排序，排除 taskCode/snCode，末尾不带 &。
 *
 * @param {object} data 任务参数
 * @returns {string} 待签名文本
 */
function buildPreSign(data) {
  const entries = Object.entries(data || {})
    .filter(([key]) => key !== 'taskCode' && key !== 'snCode')
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return entries.map(([key, value]) => key + '=' + value + '&').join('');
}

/**
 * 业务成功判定，code=0。
 *
 * @param {object} result 响应
 * @returns {boolean} 是否成功
 */
function isOk(result) {
  return Number(result && result.code) === 0;
}

/** 兼容单行/转义/带空格的 PEM 私钥，统一还原成标准换行格式。 */
function normalizePrivateKey(value) {
  const text = String(value || '')
    .trim()
    .replace(/\\n/g, '\n');
  const match = text.match(/-----BEGIN ([A-Z ]+PRIVATE KEY)-----([\s\S]*?)-----END \1-----/);
  if (!match) return text;
  const label = match[1];
  const body = match[2].replace(/\s+/g, '');
  const lines = body.match(/.{1,64}/g) || [];
  return (
    '-----BEGIN ' +
    label +
    '-----\n' +
    lines.join('\n') +
    '\n-----END ' +
    label +
    '-----'
  );
}

/** 判断接口是否返回 token 失效。 */
function isTokenError(result) {
  const code = Number(result && result.code);
  const message = String((result && (result.msg || result.message)) || '');
  return (
    [401, 10011, 10012].includes(code) ||
    /token|登录|未登录|失效|过期|expired|invalid/i.test(message)
  );
}

/** 转成数字，失败返回 null。 */
function numeric(value) {
  if (value === undefined || value === null || value === '' || value === '未知') {
    return null;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** token 失效错误。 */
class TokenExpiredError extends Error {}

class SkyworthTask {
  constructor(adapter, privateKey) {
    this.a = adapter;
    this.token = '';
    this.privateKey = privateKey;
  }

  /**
   * 发请求。
   *
   * @param {{method?: string, path: string, query?: object, body?: object,
   *          token?: string, headers?: object}} options 请求参数
   * @returns {Promise<object>} 响应 JSON
   */
  async request(options) {
    const method = String(options.method || 'GET').toUpperCase();
    const headers = Object.assign(
      {
        'User-Agent': USER_AGENT,
        Accept: 'application/json, text/plain, */*',
        'Content-Type': 'application/json',
        Referer:
          'https://servicewechat.com/' +
          MINI_APP_ID +
          '/' +
          PACKAGE_VERSION +
          '/page-frame.html',
      },
      options.token ? { Authorization: 'Bearer ' + options.token } : {},
      options.headers || {},
    );

    const response = await this.a.request({
      method,
      url: API_BASE + options.path,
      query: options.query,
      headers,
      body: method === 'GET' ? undefined : options.body,
      timeoutMs: 25000,
    });
    if (response.status !== 200) {
      throw new Error('HTTP ' + response.status);
    }
    let data = response.data;
    if (data === undefined) {
      if (response.text && response.text.trim()) {
        throw new Error('接口返回非 JSON（HTTP ' + response.status + '）');
      }
      data = {};
    }
    return data || {};
  }

  /**
   * 生成任务签名头。
   *
   * @param {object} data 任务参数
   * @returns {{sign: string, timestamp: string, nonce: string}} 签名头
   */
  taskSignHeaders(data) {
    const payload = Object.assign({}, data || {});
    const nonce = this.a.ctx.crypto.uuid();
    const timestamp = Date.now();
    payload.nonce = nonce;
    payload.timestamp = timestamp;

    const sign = this.a.ctx.crypto.rsaSign(
      buildPreSign(payload),
      this.privateKey,
      'sha256',
    );
    return { sign, timestamp: String(timestamp), nonce };
  }

  /**
   * 保存 token。
   *
   * @returns {Promise<void>}
   */
  async saveToken() {
    if (!this.token) return;
    await this.a.cacheSet(
      'auth',
      { token: this.token, updatedAt: new Date().toISOString() },
      CACHE_TTL_SECONDS,
    );
  }

  /**
   * 登录：code → ticket → token。
   *
   * @returns {Promise<void>}
   */
  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });

    const ticketResult = await this.request({
      method: 'POST',
      path: '/v2/user/exchange',
      body: { code },
    });
    const ticketData = assertOk(ticketResult, '换取 ticket');
    const ticket = ticketData && ticketData.ticket;
    if (!ticket) throw new Error('换取 ticket 未返回');

    const loginResult = await this.request({
      method: 'POST',
      path: '/v2/user/signin',
      body: { ticket },
    });
    const loginData = assertOk(loginResult, '登录');
    const token = loginData && loginData.token;
    if (!token) throw new Error('登录未返回 token');

    this.token = String(token);
    await this.saveToken();
    this.a.ctx.log.info('登录成功');
  }

  /**
   * 查用户信息。
   *
   * @returns {Promise<object>} baseInfo
   */
  async queryUser() {
    const data = assertOk(
      await this.request({ path: '/v1/get-user', token: this.token }),
      '用户查询',
      true,
    );
    const base = (data && data.baseInfo) || {};
    this.a.ctx.log.info(
      '维豆：' +
        (base.userScore === undefined ? '-' : base.userScore) +
        '，等级：' +
        (base.userGrade === undefined ? '-' : base.userGrade),
    );
    return base;
  }

  /**
   * 查任务列表。
   *
   * @returns {Promise<Array>} 任务列表
   */
  async queryTasks() {
    const data = assertOk(
      await this.request({ path: '/v1/index-task', token: this.token }),
      '任务查询',
      true,
    );
    return Array.isArray(data && data.list) ? data.list : [];
  }

  /**
   * 完成签到任务。
   *
   * @param {string} taskCode 任务编码
   * @returns {Promise<object>} 结果
   */
  async completeTask(taskCode) {
    if (!this.privateKey) {
      return {
        ok: false,
        message: '未配置 SKYWORTH_RSA_KEY，跳过签到上报',
      };
    }

    const headers = this.taskSignHeaders({ taskCode });
    const result = await this.request({
      path: '/v1/complete-task/' + taskCode,
      token: this.token,
      query: { taskCode },
      headers,
    });

    if (
      Number(result.code) === 20043 &&
      String(result.msg || '').includes('已完成')
    ) {
      return { ok: true, alreadyDone: true, message: '今日已完成' };
    }
    if (!isOk(result)) {
      if (isTokenError(result)) {
        throw new TokenExpiredError(result.msg || 'token 失效');
      }
      return {
        ok: false,
        message: '签到上报失败：' + JSON.stringify(result).slice(0, 160),
      };
    }
    return { ok: true, alreadyDone: false, message: '签到成功' };
  }

  /**
   * 签到：优先用任务列表里可见的签到任务，否则用默认任务码。
   *
   * @returns {Promise<object>} 结果
   */
  async sign() {
    const tasks = await this.queryTasks();
    const visible = tasks
      .filter((item) => SIGN_TASK_CODES.includes(item.taskLabel))
      .map((item) => item.taskLabel);
    const codes = visible.length ? visible : SIGN_TASK_CODES;

    const messages = [];
    let ok = false;
    let alreadyDone = true;
    for (const code of codes) {
      try {
        const result = await this.completeTask(code);
        messages.push(code + '：' + result.message);
        ok = ok || result.ok;
        alreadyDone = alreadyDone && result.alreadyDone === true;
      } catch (error) {
        if (error instanceof TokenExpiredError) throw error;
        messages.push(code + '：' + error.message);
        alreadyDone = false;
      }
      await this.a.sleep(500);
    }
    return { ok, alreadyDone: ok && alreadyDone, message: messages.join('；') };
  }

  /**
   * 缓存 token 优先；失效时重新登录并重试一次。
   *
   * @returns {Promise<object>} 结果
   */
  async run() {
    const cached = await this.a.cacheGet('auth', {});
    if (cached && cached.token) {
      this.token = String(cached.token);
      this.a.ctx.log.info('使用缓存 token');
    }

    try {
      if (!this.token) await this.login();
      const base = await this.queryUser();
      const result = await this.sign();
      return { ...result, points: numeric(base.userScore) };
    } catch (error) {
      if (!(error instanceof TokenExpiredError)) throw error;
      this.a.ctx.log.info('token 失效，重新登录后重试一次');
      this.token = '';
      await this.login();
      const base = await this.queryUser();
      const result = await this.sign();
      return { ...result, points: numeric(base.userScore) };
    }
  }
}

/** 断言业务成功并取 data。auth=true 时把 token 错误转换成可重登错误。 */
function assertOk(result, action, auth) {
  if (!isOk(result)) {
    const message = action + '失败：' + JSON.stringify(result).slice(0, 200);
    if (auth && isTokenError(result)) throw new TokenExpiredError(message);
    throw new Error(message);
  }
  return result.data;
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const privateKey = normalizePrivateKey(ctx.env.get('SKYWORTH_RSA_KEY'));

    if (!privateKey) {
      ctx.log.warn(
        '未配置 SKYWORTH_RSA_KEY：只查询账号，不执行签到上报。' +
          '把 RSA 私钥放进站点环境变量即可，不要提交到仓库。',
      );
    }

    const task = new SkyworthTask(adapter, privateKey);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof TokenExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    if (typeof result.points === 'number') {
      await ctx.points.sync({
        balance: result.points,
        estimated: false,
        rulesText: '签到得维豆，具体以创维会员中心小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics:
        typeof result.points === 'number' ? { pointsAfter: result.points } : undefined,
      data: typeof result.points === 'number' ? { balance: result.points } : undefined,
    };
  },
  __test: { buildPreSign, isOk, normalizePrivateKey },
};
