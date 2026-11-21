'use strict';

/**
 * 华住会每日签到。
 *
 * 迁移自青龙脚本 huazhu.js：
 *   - authCheck 换 sId，缓存优先，失效后重新登录并重试一次
 *   - 会员信息、签到状态、签到接口路径和请求头不变
 *   - 业务成功码 businessCode=1000（部分接口 code=200）
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx286efc12868f2559';
const PACKAGE_VERSION = '580';
const LOGIN_BASE = 'https://hweb-minilogin.huazhu.com/api';
const PERSONAL_BASE = 'https://hweb-personalcenter.huazhu.com';
const SIGN_BASE = 'https://appgw.huazhu.com';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  'MicroMessenger MiniProgramEnv/Windows';
const CACHE_TTL_SECONDS = 7 * 86400;

/**
 * 华住业务成功判定。
 *
 * @param {object} data 响应
 * @returns {boolean} 是否成功
 */
function isOk(data) {
  return (
    String(data && data.businessCode) === '1000' ||
    Number(data && data.code) === 200
  );
}

/**
 * 解释签到接口结果。
 *
 * @param {object} data sign_in 响应
 * @returns {{action: 'success'|'duplicate'|'failed', message: string, point: number|string}} 结果
 */
function interpretSignResult(data) {
  if (isOk(data)) {
    const content =
      data && data.content && typeof data.content === 'object' ? data.content : {};
    return {
      action: 'success',
      message:
        '签到成功' +
        (content.point !== undefined ? '，获得 ' + content.point + ' 积分' : ''),
      point: content.point === undefined ? '未知' : content.point,
    };
  }
  if (String(data && data.businessCode) === '5010') {
    return { action: 'duplicate', message: '今日已签到', point: 0 };
  }
  return {
    action: 'failed',
    message:
      '签到失败（businessCode=' +
      ((data && data.businessCode) || '未知') +
      '）',
    point: 0,
  };
}

/** 转成数字，失败返回 null。 */
function numeric(value) {
  if (value === undefined || value === null || value === '' || value === '未知') {
    return null;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** sId 失效错误。 */
class SessionExpiredError extends Error {}

class HuazhuTask {
  constructor(adapter) {
    this.a = adapter;
    this.sId = '';
    this.memberId = '';
  }

  /**
   * 微信小程序请求头。
   *
   * @param {string} sId 会话
   * @returns {object} 请求头
   */
  wxHeaders(sId) {
    return {
      'Content-Type': 'application/json',
      'Client-Platform': 'WX-MP',
      version: '',
      sId: sId || '',
      Referer:
        'https://servicewechat.com/' +
        MINI_APP_ID +
        '/' +
        PACKAGE_VERSION +
        '/page-frame.html',
    };
  }

  /**
   * 签到页请求头。
   *
   * @param {string} sId 会话
   * @returns {object} 请求头
   */
  signHeaders(sId) {
    return {
      'Content-Type': 'application/json;charset=UTF-8',
      Origin: 'https://cdn.huazhu.com',
      Referer: 'https://cdn.huazhu.com/hzapp-signinfe/',
      sId: sId || '',
    };
  }

  /**
   * 发请求并解析 JSON。
   *
   * @param {{method?: string, url: string, headers?: object, body?: object, query?: object}} options 请求参数
   * @returns {Promise<{status: number, data: object}>} 响应
   */
  async request(options) {
    const method = String(options.method || 'GET').toUpperCase();
    const response = await this.a.request({
      method,
      url: options.url,
      headers: Object.assign(
        {
          'User-Agent': USER_AGENT,
          Accept: 'application/json, text/plain, */*',
        },
        options.headers || {},
      ),
      query: options.query,
      body: method === 'GET' ? undefined : options.body,
      timeoutMs: 25000,
    });
    let data = response.data;
    if (data === undefined) {
      if (response.text && response.text.trim()) {
        throw new Error('接口返回非 JSON（HTTP ' + response.status + '）');
      }
      data = {};
    }
    return { status: response.status, data: data || {} };
  }

  /**
   * 用 code 登录换 sId。
   *
   * @returns {Promise<void>}
   */
  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const result = await this.request({
      method: 'POST',
      url: LOGIN_BASE + '/applet/authCheck?code=' + encodeURIComponent(code),
      headers: this.wxHeaders(''),
      body: {},
    });

    const data = result.data || {};
    if (result.status !== 200 || !isOk(data) || !data.Result) {
      throw new Error('登录失败 HTTP ' + result.status);
    }

    this.sId = String((data.Extend && data.Extend.crossAuth) || data.Data || '');
    this.memberId = String((data.Extend && data.Extend.memberId) || '');
    if (!this.sId) throw new Error('登录响应缺少 sId');

    await this.a.cacheSet(
      'auth',
      {
        sId: this.sId,
        memberId: this.memberId,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
    this.a.ctx.log.info('登录成功');
  }

  /**
   * 读缓存 sId。
   *
   * @returns {Promise<string>} sId
   */
  async cachedSId() {
    const item = await this.a.cacheGet('auth', {});
    return item && item.sId ? String(item.sId) : '';
  }

  /**
   * 查会员信息。
   *
   * @returns {Promise<{point: number|null}>} 会员积分
   */
  async queryMember() {
    const result = await this.request({
      method: 'POST',
      url: PERSONAL_BASE + '/personalCenter/rightAndInterest/getBriefInfo',
      headers: this.wxHeaders(this.sId),
      body: {},
    });
    const data = result.data || {};
    if (result.status !== 200 || !isOk(data)) {
      throw new SessionExpiredError('会员查询失败 HTTP ' + result.status);
    }
    const content = data.content || {};
    const basic = content.basicInfo || {};
    const point = numeric(basic.point);
    this.a.ctx.log.info(
      '会员信息已读取，等级：' +
        (basic.memberLevelText || '-') +
        '，积分：' +
        (point === null ? '-' : point),
    );
    return { point };
  }

  /**
   * 查签到状态。
   *
   * @returns {Promise<object>} content
   */
  async querySignHeader() {
    const result = await this.request({
      url: SIGN_BASE + '/game/sign_header',
      headers: this.signHeaders(this.sId),
    });
    const data = result.data || {};
    if (result.status !== 200 || !isOk(data)) {
      throw new SessionExpiredError('签到状态查询失败 HTTP ' + result.status);
    }
    const content = data.content || {};
    this.a.ctx.log.info(
      '今日' +
        (content.signToday ? '已签' : '未签') +
        '，签到积分：' +
        (content.point === undefined ? '-' : content.point) +
        '，会员积分：' +
        (content.memberPoint === undefined ? '-' : content.memberPoint),
    );
    return content;
  }

  /**
   * 签到。
   *
   * @returns {Promise<object>} 结果
   */
  async sign() {
    const before = await this.querySignHeader();
    const points = numeric(before.memberPoint);
    if (before.signToday) {
      return { ok: true, alreadyDone: true, message: '今日已签到', points };
    }

    const result = await this.request({
      url: SIGN_BASE + '/game/sign_in',
      headers: this.signHeaders(this.sId),
      query: { date: Math.floor(Date.now() / 1000) },
    });
    const outcome = interpretSignResult(result.data || {});

    let after = points;
    if (outcome.action === 'success') {
      try {
        const content = await this.querySignHeader();
        after = numeric(content.memberPoint) ?? after;
      } catch (error) {
        this.a.ctx.log.warn('签到后积分刷新失败：' + (error.message || error));
      }
    }

    return {
      ok: outcome.action === 'success' || outcome.action === 'duplicate',
      alreadyDone: outcome.action === 'duplicate',
      message: outcome.message,
      points: after,
    };
  }

  /**
   * 缓存 sId 优先；失效时重新登录并重试一次。
   *
   * @returns {Promise<object>} 结果
   */
  async run() {
    this.sId = await this.cachedSId();
    let memberPoint = null;
    if (this.sId) {
      this.a.ctx.log.info('使用缓存 sId');
      try {
        memberPoint = (await this.queryMember()).point;
      } catch (error) {
        if (!(error instanceof SessionExpiredError)) throw error;
        this.a.ctx.log.info('缓存 sId 失效，重新登录');
        this.sId = '';
      }
    }

    if (!this.sId) await this.login();

    try {
      const member = await this.queryMember();
      const result = await this.sign();
      return { ...result, points: result.points ?? member.point ?? memberPoint };
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) throw error;
      this.a.ctx.log.info('sId 失效，重新登录后重试一次');
      this.sId = '';
      await this.login();
      const member = await this.queryMember();
      const result = await this.sign();
      return { ...result, points: result.points ?? member.point };
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new HuazhuTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'sId 已过期'));
      }
      throw error;
    }

    if (typeof result.points === 'number') {
      await ctx.points.sync({
        balance: result.points,
        estimated: false,
        rulesText: '签到得会员积分，具体以华住会小程序页面为准',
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
  HuazhuTask,
  SessionExpiredError,
  numeric,
  __test: { isOk, interpretSignResult },
};
