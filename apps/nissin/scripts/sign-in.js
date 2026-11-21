'use strict';

/**
 * 日清食品体验馆小程序签到。
 *
 * 迁移自青龙脚本 nissin.js：
 *   - code 换 openId，再换 accessToken，token 缓存优先
 *   - /sign-in/statistics 查签到状态，/sign-in 签到
 *   - /auth/user/current 查用户，/member/point 查积分
 *   - 保留 Auth-Status=false -> 900001 的判断和游戏任务入口
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx21b71db59d93bd6d';
const API_BASE = 'https://foodhall-prod-api.nissinfoodium.com.cn/miniapp';
const GAME_BASE = 'https://foodhall-prod.nissinfoodium.com.cn';
const PAGE_VERSION = '74';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) MicroMessenger/3.9.12 MiniProgramEnv/Windows WindowsWechat/WMPF';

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

/** 需要先注册/绑定。 */
class RegistrationRequiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RegistrationRequiredError';
  }
}

function maskPhone(phone = '') {
  return String(phone).replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function isTokenError(error) {
  const message = String((error && error.message) || error || '');
  const code = Number(error && error.code);
  return (
    [401, 900001].includes(code) ||
    /401|900001|token|登录|授权|Auth-Status|invalid/i.test(message)
  );
}

class NissinTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.redOpenId = '';
    this.userId = '';
    this.user = {};
    this.signInfo = {};
  }

  getHeaders(extra = {}) {
    const headers = {
      'User-Agent': USER_AGENT,
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
      Accept: 'application/json, text/plain, */*',
      ...extra,
    };
    if (this.token) headers.Authorization = 'Bearer ' + this.token;
    return headers;
  }

  /** 返回业务响应中的 data。 */
  async request({ method = 'GET', apiPath, body, params, skipToken = false, responseType }) {
    const upperMethod = String(method).toUpperCase();
    const path = apiPath.startsWith('/') ? apiPath : '/' + apiPath;
    const headers = this.getHeaders(
      upperMethod === 'POST' ? { 'Content-Type': 'application/json' } : {},
    );
    if (skipToken) delete headers.Authorization;

    let response;
    try {
      response = await this.a.request({
        method: upperMethod,
        url: API_BASE + path,
        headers,
        query: params,
        body: upperMethod === 'GET' ? undefined : body,
        responseType,
        timeoutMs: 15000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    const result = response.data || {};
    if (response.status !== 200) {
      throw new ApiError(
        'HTTP ' + response.status + '：' + JSON.stringify(result).slice(0, 200),
        undefined,
        response.status,
      );
    }
    const authStatus =
      response.headers['auth-status'] !== undefined
        ? response.headers['auth-status']
        : response.headers['Auth-Status'];
    if (String(authStatus).toLowerCase() === 'false') {
      throw new SessionExpiredError('Auth-Status=false');
    }
    if (!result || Number(result.code) !== 0) {
      const error = new ApiError(
        (result && (result.msg || result.message)) || JSON.stringify(result).slice(0, 200),
        result && result.code,
        response.status,
      );
      if (isTokenError(error)) throw new SessionExpiredError(error.message);
      throw error;
    }
    return result.data;
  }
  applyToken(data = {}) {
    this.token = data.accessToken || data.access_token || '';
    this.redOpenId = data.redOpenId || data.openId || data.open_id || '';
    this.userId = data.userId || data.user_id || '';
  }

  async loadCachedToken() {
    const cached = await this.a.cacheGet('auth', null);
    if (!cached || !cached.accessToken) return false;
    this.token = String(cached.accessToken);
    this.redOpenId = String(cached.redOpenId || '');
    this.userId = String(cached.userId || '');
    return true;
  }

  async saveCachedToken() {
    if (!this.token) return;
    await this.a.cacheSet(
      'auth',
      {
        accessToken: this.token,
        redOpenId: this.redOpenId,
        userId: this.userId,
        mobile: (this.user && this.user.mobile) || '',
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCachedToken() {
    this.token = '';
    this.redOpenId = '';
    this.userId = '';
    this.user = {};
    this.signInfo = {};
    await this.a.cacheDelete('auth');
  }

  async loginByWxCode() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const openData = await this.request({
      method: 'POST',
      apiPath: '/auth/getOpenId',
      skipToken: true,
      body: { code, invitorMemberId: 0 },
    });
    this.redOpenId = (openData && openData.openId) || '';
    if (!this.redOpenId) {
      throw new RegistrationRequiredError('auth/getOpenId 未返回 openId，请先在日清食品小程序登录/注册');
    }

    let loginData;
    try {
      loginData = await this.request({
        method: 'POST',
        apiPath: '/auth/login',
        skipToken: true,
        body: { openId: this.redOpenId },
      });
    } catch (error) {
      if (/注册|未绑定|绑定手机|手机号|实名/i.test(error.message || '')) {
        throw new RegistrationRequiredError(error.message);
      }
      throw error;
    }

    this.applyToken({ ...(loginData || {}), redOpenId: this.redOpenId });
    if (!this.token) {
      throw new RegistrationRequiredError('auth/login 未返回 accessToken，请先在日清食品小程序登录/注册');
    }
    await this.saveCachedToken();
    this.a.ctx.log.info('登录成功：userId=' + (this.userId || '未知'));
  }

  async checkToken() {
    try {
      await this.getSignInInfo(true);
      return true;
    } catch (error) {
      return false;
    }
  }

  async ensureAuth() {
    const cached = await this.loadCachedToken();
    if (cached) {
      if (!(await this.checkToken())) {
        this.a.ctx.log.info('缓存 token 失效，重新登录');
        await this.clearCachedToken();
      }
    }
    if (!this.token) await this.loginByWxCode();
  }

  async getUser() {
    try {
      const data = await this.request({ apiPath: '/auth/user/current' });
      this.user = data || {};
      await this.saveCachedToken();
      this.a.ctx.log.info(
        '用户：' +
          (this.user.nickname || this.user.name || '') +
          ' ' +
          maskPhone(this.user.mobile),
      );
      return this.user;
    } catch (error) {
      if (error instanceof SessionExpiredError || isTokenError(error)) throw error;
      this.a.ctx.log.warn('查询用户失败：' + (error.message || error));
      return {};
    }
  }

  async getSignInInfo(silent = false) {
    const data = await this.request({ apiPath: '/sign-in/statistics' });
    this.signInfo = data || {};
    if (!silent) {
      this.a.ctx.log.info(
        '签到状态：' +
          (data && data.hasSignedToday ? '已签' : '未签') +
          ' 连续' +
          ((data && data.continuousDays) || 0) +
          '天 总' +
          ((data && data.totalDays) || 0) +
          '天 今日' +
          (data && data.todayPoints !== undefined ? data.todayPoints : '未知') +
          '积分',
      );
    }
    return this.signInfo;
  }

  async doSign() {
    if (this.signInfo && this.signInfo.hasSignedToday) {
      return { alreadyDone: true, message: '今日已签到' };
    }
    try {
      const data = await this.request({
        method: 'POST',
        apiPath: '/sign-in',
        body: {},
      });
      const gain = data === undefined || data === null ? null : data;
      return {
        alreadyDone: false,
        message: '签到成功' + (gain === null ? '' : '：+' + gain + '积分'),
        gained: numeric(gain),
      };
    } catch (error) {
      if (/已签到|重复|今日.*签/i.test(error.message || '')) {
        return { alreadyDone: true, message: '今日已签到' };
      }
      throw error;
    }
  }

  async queryPoints() {
    try {
      const data = await this.request({ apiPath: '/member/point' });
      const balance = numeric(data && data.availablePoints);
      if (balance !== null) this.a.ctx.log.info('当前积分：' + balance);
      return balance;
    } catch (error) {
      this.a.ctx.log.warn('查询积分失败：' + (error.message || error));
      return null;
    }
  }

  async getTaskList() {
    try {
      const data = await this.request({ apiPath: '/taskCenter/getEffectiveTask' });
      return Array.isArray(data) ? data : [];
    } catch (error) {
      if (error instanceof SessionExpiredError || isTokenError(error)) throw error;
      this.a.ctx.log.warn('查询任务列表失败：' + (error.message || error));
      return [];
    }
  }

  async enterGame() {
    try {
      const beforeTasks = await this.getTaskList();
      const gameTask = beforeTasks.find((item) => item && item.ruleType === 'PLAY_GAME');
      if (gameTask) {
        this.a.ctx.log.info('玩游戏任务：' + (gameTask.complete ? '已完成' : '未完成'));
      }

      const gameConfig = await this.request({ apiPath: '/game/config' });
      await this.request({
        method: 'POST',
        apiPath: '/game/login',
        body: { loginIp: '', loginLocation: '' },
      });
      const playCount = await this.request({ apiPath: '/game/count' });

      const gameUrl =
        GAME_BASE +
        '/game/index.html?version=' +
        Date.now() +
        '&token=' +
        encodeURIComponent(this.token) +
        '&user_id=' +
        encodeURIComponent(this.userId || this.user.id || '') +
        '&webViewHeight=800';
      const page = await this.a.request({
        method: 'GET',
        url: gameUrl,
        headers: {
          'User-Agent': USER_AGENT,
          Referer:
            'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
        },
        responseType: 'text',
        timeoutMs: 15000,
      });
      if (page.status >= 200 && page.status < 400) {
        this.a.ctx.log.info(
          '已进入游戏：' +
            ((gameConfig && gameConfig.shareTitle) || '日清消消乐') +
            ' 剩余次数=' +
            (playCount === undefined || playCount === null ? '未知' : playCount),
        );
      } else {
        this.a.ctx.log.warn('进入游戏页面异常：HTTP ' + page.status);
      }

      const afterTasks = await this.getTaskList();
      const updated = afterTasks.find((item) => item && item.ruleType === 'PLAY_GAME');
      if (updated) {
        this.a.ctx.log.info('玩游戏任务更新：' + (updated.complete ? '已完成' : '未完成'));
      }
      return { playCount: numeric(playCount), gameTitle: (gameConfig && gameConfig.shareTitle) || '' };
    } catch (error) {
      this.a.ctx.log.warn('进入游戏失败：' + (error.message || error));
      return {};
    }
  }

  async runOnce() {
    await this.ensureAuth();
    await this.getUser();
    await this.getSignInInfo();
    const sign = await this.doSign();
    if (!sign.alreadyDone) await this.getSignInInfo();
    const balance = await this.queryPoints();
    const game = await this.enterGame();
    return {
      ...sign,
      balance,
      game,
      continuousDays: numeric(this.signInfo && this.signInfo.continuousDays) || 0,
      totalDays: numeric(this.signInfo && this.signInfo.totalDays) || 0,
    };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new NissinTask(adapter);

    let result;
    try {
      result = await task.runOnce();
    } catch (error) {
      if (error instanceof RegistrationRequiredError) {
        throw ctx.manualRequired(error.message + '，请先在日清食品小程序注册会员', {
          details: { action: 'register' },
        });
      }
      if (!(error instanceof SessionExpiredError) && !isTokenError(error)) throw error;

      ctx.log.info('登录态失效，重新登录后重试一次');
      await task.clearCachedToken();
      try {
        await task.loginByWxCode();
        result = await task.runOnce();
      } catch (retryError) {
        if (retryError instanceof RegistrationRequiredError) {
          throw ctx.manualRequired(
            retryError.message + '，请先在日清食品小程序注册会员',
            { details: { action: 'register' } },
          );
        }
        if (retryError instanceof SessionExpiredError || isTokenError(retryError)) {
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
        rulesText: '日清食品体验馆每日签到积分，具体以小程序页面为准',
      });
    }

    return {
      ok: true,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: balance === null ? undefined : { pointsAfter: balance },
      data: {
        balance,
        continuousDays: result.continuousDays,
        totalDays: result.totalDays,
        game: result.game,
      },
    };
  },
  NissinTask,
  __test: { isTokenError, numeric },
};
