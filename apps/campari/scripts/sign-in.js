'use strict';

/**
 * 金巴厘杯中空间每日签到。
 *
 * 迁移自青龙脚本 campari.js，保留原接口与 Bearer token：
 *   - 取码：adapter.getCode()
 *   - 请求：adapter.request()（ctx.http 白名单）
 *   - token/openid 缓存：adapter.cacheGet/cacheSet('auth')（按账号隔离）
 *   - 单账号：只处理 ctx.account
 *
 * 上游没有单独的签到接口，wechatInfoSignIn 同时承担签到和状态查询；
 * 重复签到按成功处理。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx059d0e2508ab7045';
const API_BASE = 'https://camparicrm.81680.cn';
const PAGE_VERSION = '70';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) MicroMessenger/3.9.12 MiniProgramEnv/Windows ' +
  'WindowsWechat/WMPF';
const CACHE_TTL_SECONDS = 7 * 86400;
const RULES_TEXT = '签到得积分，积分可在金巴厘杯中空间小程序兑换权益；具体以页面为准';

/**
 * 把 pointFlowList 最后一条转成奖励文本。
 *
 * @param {Array} list 积分流水
 * @returns {string} 例如「积分+5，连续3天」
 */
function rewardText(list) {
  if (!Array.isArray(list) || list.length === 0) return '';
  const last = list[list.length - 1] || {};
  const parts = [];
  if (last.leftPoint !== undefined) parts.push('积分+' + last.leftPoint);
  if (last.signInDay !== undefined) parts.push('连续' + last.signInDay + '天');
  return parts.join('，');
}

/**
 * 取积分流水里最后一条的剩余积分，作为账号当前余额。
 *
 * @param {Array} list 积分流水
 * @returns {number|null} 余额
 */
function latestBalance(list) {
  if (!Array.isArray(list)) return null;
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const item = list[index] || {};
    if (item.leftPoint === undefined || item.leftPoint === null || item.leftPoint === '') {
      continue;
    }
    const value = Number(item.leftPoint);
    if (Number.isFinite(value)) return value;
  }
  return null;
}

/**
 * 纯函数：解释签到信息。
 *
 * @param {object} result wechatInfoSignIn 响应
 * @returns {{action: 'signed'|'duplicate'|'failed', message: string, balance: number|null}}
 */
function interpretSignInfo(result) {
  if (!result || Number(result.code) !== 200) {
    return {
      action: 'failed',
      message: (result && (result.msg || result.message)) || '接口返回异常',
      balance: null,
    };
  }

  const data = result.data && typeof result.data === 'object' ? result.data : {};
  const reward = rewardText(data.pointFlowList);
  const balance = latestBalance(data.pointFlowList);

  if (Number(data.todaySignInFlag) === 1) {
    return {
      action: 'duplicate',
      message: '今日已签到' + (reward ? '，' + reward : ''),
      balance,
    };
  }
  return {
    action: 'signed',
    message: '签到完成' + (reward ? '，' + reward : ''),
    balance,
  };
}

/** token 失效错误。 */
class TokenExpiredError extends Error {}

/**
 * 单个账号的签到任务。
 */
class CampariTask {
  /**
   * @param {object} adapter 迁移适配器
   */
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.openid = '';
  }

  get log() {
    return this.a.ctx.log;
  }

  /**
   * 发 JSON 请求，Bearer token 可选。
   *
   * @param {string} apiPath 接口路径
   * @param {object} body 请求体
   * @param {string} [token] 登录 token
   * @returns {Promise<object>} 响应 JSON
   */
  async requestJson(apiPath, body, token) {
    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
      Referer:
        'https://servicewechat.com/' +
        MINI_APP_ID +
        '/' +
        PAGE_VERSION +
        '/page-frame.html',
    };
    if (token) headers.Authorization = 'Bearer ' + token;

    const response = await this.a.request({
      method: 'POST',
      baseURL: API_BASE,
      path: apiPath,
      headers,
      body: body || {},
      timeoutMs: 20000,
    });

    if (response.status !== 200) {
      throw new Error(apiPath + ' HTTP ' + response.status);
    }
    const data = response.data;
    if (!data || typeof data !== 'object') {
      throw new Error(apiPath + ' 返回非 JSON');
    }
    if (Number(data.code) !== 200) {
      throw new Error(data.msg || '接口错误：' + (data.code || 'unknown'));
    }
    return data;
  }

  /**
   * 用 code 登录。
   *
   * @returns {Promise<void>}
   */
  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const result = await this.requestJson(
      '/cgs-api/wxApi/getCodeToSession/' + encodeURIComponent(code),
      {},
      '',
    );
    const data = result.data && typeof result.data === 'object' ? result.data : {};
    const token = String(data.token || '').trim();
    if (!token) throw new Error('登录未返回 token');

    this.token = token;
    this.openid = String(data.openid || '');
    await this.saveToken();
    this.log.info('登录成功');
  }

  /**
   * 缓存 token。
   *
   * @returns {Promise<void>}
   */
  async saveToken() {
    if (!this.token) return;
    await this.a.cacheSet(
      'auth',
      { token: this.token, openid: this.openid },
      CACHE_TTL_SECONDS,
    );
  }

  /**
   * 清除缓存。
   *
   * @returns {Promise<void>}
   */
  async removeToken() {
    await this.a.cacheDelete('auth');
    this.token = '';
    this.openid = '';
  }

  /**
   * 查询签到信息；这个接口同时完成签到。
   *
   * @returns {Promise<{ok: boolean, message: string, alreadyDone?: boolean, balance?: number|null}>} 结果
   */
  async signInfo() {
    try {
      const result = await this.requestJson(
        '/cgs-api/wxApi/wechatUser/wechatInfoSignIn',
        {},
        this.token,
      );
      const outcome = interpretSignInfo(result);
      return {
        ok: outcome.action === 'signed' || outcome.action === 'duplicate',
        alreadyDone: outcome.action === 'duplicate',
        message: outcome.message,
        balance: outcome.balance,
      };
    } catch (error) {
      if (/token|授权|登录|401|403|过期|失效|认证失败/i.test(error.message)) {
        throw new TokenExpiredError(error.message);
      }
      throw error;
    }
  }

  /**
   * 缓存 token 优先；失效时重新登录。
   *
   * @returns {Promise<object>} 结果
   */
  async run() {
    const cached = await this.a.cacheGet('auth', {});
    if (cached && cached.token) {
      this.token = String(cached.token);
      this.openid = String(cached.openid || '');
      this.log.info('使用缓存 token');
    }

    if (this.token) {
      try {
        return await this.signInfo();
      } catch (error) {
        if (!(error instanceof TokenExpiredError)) throw error;
        this.log.info('缓存 token 失效，重新登录');
        await this.removeToken();
      }
    }

    await this.login();
    try {
      return await this.signInfo();
    } catch (error) {
      if (error instanceof TokenExpiredError) {
        throw this.a.ctx.authExpired(error.message);
      }
      throw error;
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new CampariTask(adapter);
    const result = await task.run();

    const hasBalance = typeof result.balance === 'number';
    if (hasBalance) {
      await ctx.points.sync({
        balance: result.balance,
        estimated: false,
        rulesText: RULES_TEXT,
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: hasBalance ? { pointsAfter: result.balance } : undefined,
      data: hasBalance ? { balance: result.balance } : undefined,
    };
  },
  __test: {
    rewardText,
    latestBalance,
    interpretSignInfo,
  },
};
