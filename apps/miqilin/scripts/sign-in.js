'use strict';

/**
 * 米其林会员小程序每日任务。
 *
 * 迁移自青龙脚本 miqilin.js：
 *   - GET /bff/wechat/login/{code} 换 access_token
 *   - GET /bff/profile 查会员积分
 *   - POST /op/points/share/have 每日分享任务（最多 10 次）
 *   - 问卷任务暂未接入，保留后续扩展
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx14413dafd16b9540';
const API_BASE = 'https://ulp.michelin.com.cn';
const PAGE_VERSION = '130';
const CACHE_TTL_SECONDS = 7 * 86400;
const SHARE_CODE = 'COM-MHT-93';
const USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 15_4_1 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.31(0x18001f37) NetType/WIFI Language/zh_CN';
const PROFILE_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/116.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781 NetType/WIFI ' +
  'MiniProgramEnv/Windows WindowsWechat/WMPF XWEB/50249';

class ApiError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
  }
}

class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function isTokenError(message) {
  return /token|登录|授权|未登录|失效|过期|401|403/i.test(String(message || ''));
}

class MiqilinTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.points = null;
  }

  async request(path, options = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    let response;
    try {
      response = await this.a.request({
        method,
        url: API_BASE + path,
        headers: {
          Host: 'ulp.michelin.com.cn',
          'User-Agent': options.profile ? PROFILE_UA : USER_AGENT,
          Accept: '*/*',
          Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
          ...(options.auth ? { Authorization: this.token } : {}),
          ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
        },
        body: method === 'GET' ? undefined : options.data || {},
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error));
    }
    const result = response.data || {};
    if (response.status !== 200) {
      throw new ApiError('HTTP ' + response.status + '：' + JSON.stringify(result).slice(0, 200));
    }
    return result;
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

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const result = await this.request('/bff/wechat/login/' + encodeURIComponent(code));
    const token = result && result.data && result.data.token && result.data.token.access_token;
    if (!token) throw new ApiError('登录响应未返回 access_token');
    this.token = String(token);
    await this.saveCache();
    this.a.ctx.log.info('登录成功');
  }

  async profile(log = true) {
    const result = await this.request('/bff/profile', { auth: true, profile: true });
    const data = result.data || {};
    if (data.points === undefined && data.code && Number(data.code) !== 200) {
      throw new SessionExpiredError('会员信息查询失败');
    }
    this.points = numeric(data.points);
    if (log) {
      this.a.ctx.log.info('积分：' + (this.points === null ? '未知' : this.points));
    }
    return data;
  }

  async share() {
    const result = await this.request('/op/points/share/have', {
      method: 'POST',
      auth: true,
      profile: true,
      data: { type: 'ARTICLE', code: SHARE_CODE },
    });
    if (Number(result.code) !== 200) {
      const message = String(result.message || result.msg || JSON.stringify(result).slice(0, 200));
      if (isTokenError(message)) throw new SessionExpiredError(message);
      return { ok: false, message };
    }
    return { ok: true, message: '分享成功' };
  }

  async run() {
    const cached = await this.loadCache();
    if (cached) {
      this.a.ctx.log.info('使用缓存 token');
      try {
        await this.profile(false);
      } catch (error) {
        if (!(error instanceof SessionExpiredError) && !isTokenError(error.message)) throw error;
        this.a.ctx.log.info('缓存 token 失效，重新登录');
        await this.clearCache();
      }
    }

    if (!this.token) await this.login();
    await this.profile();

    let success = 0;
    let failed = 0;
    let lastError = '';
    for (let index = 0; index < 10; index += 1) {
      const result = await this.share();
      if (result.ok) success += 1;
      else {
        failed += 1;
        lastError = result.message || lastError;
      }
    }
    this.a.ctx.log.info('分享任务：成功 ' + success + ' 次，失败 ' + failed + ' 次');
    await this.profile(false);
    if (success === 0) {
      return {
        ok: false,
        message: '每日分享未成功' + (lastError ? '：' + lastError : ''),
        points: this.points,
      };
    }
    return {
      ok: true,
      message:
        '每日分享完成：成功 ' +
        success +
        ' 次' +
        (failed ? '，失败 ' + failed + ' 次' : ''),
      points: this.points,
    };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new MiqilinTask(adapter);
    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    if (typeof result.points === 'number') {
      await ctx.points.sync({
        balance: result.points,
        estimated: false,
        rulesText: '米其林会员分享/问卷任务积分，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok !== false,
      message: result.message,
      metrics: typeof result.points === 'number' ? { pointsAfter: result.points } : undefined,
      data: typeof result.points === 'number' ? { balance: result.points } : undefined,
    };
  },
  MiqilinTask,
  __test: { numeric, isTokenError },
};
