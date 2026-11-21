'use strict';

/**
 * OPPO 小程序会员积分签到。
 *
 * 迁移自青龙脚本 oppo.js：
 *   - POST /user/pre/auth 用微信 code 换 sessionId / encryptedSession / openId
 *   - GET  /member/info、/member/baseInfo 查询会员与积分
 *   - GET  /activity/signIn/entrance 查询签到入口
 *   - 从签到 H5 积木页 HTML 的 SignIn 楼层发现当期活动 id
 *   - GET/POST hd.opposhop.cn 签到详情 / 签到
 *
 * 小程序接口成功码 ret=1；H5 接口成功码 code=200 或 succeed=true。
 * 原脚本的 wx_server 取码已替换为 ctx.yyb.getCode，不依赖本地文件/wx_server。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxe705c556754a1de2';
const PAGE_VERSION = '361';
const MINI_API = 'https://omoapplet-api-cn.heytap.com';
const H5_API = 'https://hd.opposhop.cn';
// 仅作回落：2026-06 那期，过期后 signIn 会返回「活动已经结束」
const SIGN_ACTIVITY_ID = '2061050217641549824';
const CREDITS_ADD_ACTION_ID = '1788913e6d9e4683b8b9ab0088733560';
const BUSINESS = 1;
const SIGN_PAGE =
  'https://hd.opposhop.cn/bp/b371ce270f7509f0?nightModelEnable=true&utm_source=huiyuanwx&utm_medium=me_qiandao';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) MicroMessenger/3.9.12 MiniProgramEnv/Windows WindowsWechat/WMPF';
const H5_USER_AGENT =
  'Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/107.0.0.0 ' +
  'Mobile Safari/537.36 MicroMessenger/8.0.30';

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

/** 判断响应是否为 session 失效。 */
function isTokenError(error) {
  const code = String((error && error.code) || '');
  const message = String((error && error.message) || '');
  if (['401', '403', '-1'].includes(code)) return true;
  return /session|token|登录|未登录|会话|失效|过期|授权|重登/i.test(message);
}

/** 取数字，失败返回 null。 */
function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** 奖励类型文案，与青龙脚本一致。 */
function awardTypeName(type) {
  const map = {
    0: '无奖励',
    1: '积分',
    2: '优惠券',
    3: '抽奖机会',
  };
  return map[Number(type)] || '类型' + type;
}

/** 本地日期 YYYY-MM-DD，签到详情用本地日期比对。 */
function todayText(date) {
  const now = date || new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return y + '-' + m + '-' + d;
}

/** 截断日志里的响应体。 */
function short(value, max = 500) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? text.slice(0, max) + '...' : text;
}

class OppoTask {
  constructor(adapter) {
    this.a = adapter;
    this.sessionId = '';
    this.encryptedSession = '';
    this.openId = '';
    this.memberInfo = {};
    this.baseInfo = {};
    this.signActivityId = SIGN_ACTIVITY_ID;
    this.creditsAddActionId = CREDITS_ADD_ACTION_ID;
    this.signDetail = {};
  }

  miniHeaders(extra = {}) {
    return {
      'content-type': 'application/json',
      'User-Agent': USER_AGENT,
      Accept: 'application/json, text/plain, */*',
      s_channel: 'oppo',
      source_type: '2',
      s_version: '010000',
      spCallSource: 'oppohy',
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
      sessionId: this.sessionId || '',
      NEWOPPOSID: this.encryptedSession || '',
      openid: this.openId || '',
      sa_distinct_id: this.openId || '',
      constToken: this.sessionId || '',
      ...extra,
    };
  }

  h5Headers(extra = {}) {
    return {
      'content-type': 'application/json',
      'User-Agent': USER_AGENT,
      Accept: 'application/json, text/plain, */*',
      Origin: H5_API,
      Referer: SIGN_PAGE,
      sessionId: this.sessionId || '',
      NEWOPPOSID: this.encryptedSession || '',
      openid: this.openId || '',
      sa_distinct_id: this.openId || '',
      constToken: this.sessionId || '',
      Cookie: [
        'NEWOPPOSID=' + encodeURIComponent(this.encryptedSession || ''),
        'sessionId=' + encodeURIComponent(this.sessionId || ''),
        'openid=' + encodeURIComponent(this.openId || ''),
      ].join('; '),
      ...extra,
    };
  }

  async miniRequest(method, path, data = {}) {
    const upperMethod = String(method || 'GET').toUpperCase();
    let response;
    try {
      response = await this.a.request({
        method: upperMethod,
        url: MINI_API + path,
        headers: this.miniHeaders(),
        query: upperMethod === 'GET' ? data : undefined,
        body: upperMethod === 'GET' ? undefined : data,
        timeoutMs: 25000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    const result = response.data || {};
    if (response.status !== 200) {
      throw new ApiError(path + ' HTTP ' + response.status + '：' + short(result), undefined, response.status);
    }
    if (result.ret && String(result.ret) !== '1') {
      const error = new ApiError(
        path + ' 失败：' + (result.errMsg || result.message || short(result)),
        result.ret,
        response.status,
      );
      if (isTokenError(error)) throw new SessionExpiredError(error.message);
      throw error;
    }
    return result;
  }

  async h5Request(method, path, data = {}) {
    const upperMethod = String(method || 'GET').toUpperCase();
    let response;
    try {
      response = await this.a.request({
        method: upperMethod,
        url: H5_API + path,
        headers: this.h5Headers(),
        query: upperMethod === 'GET' ? data : undefined,
        body: upperMethod === 'GET' ? undefined : data,
        timeoutMs: 25000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    const result = response.data || {};
    if (response.status !== 200) {
      throw new ApiError(path + ' HTTP ' + response.status + '：' + short(result), result.code, response.status);
    }
    if (Number(result.code) !== 200 && result.succeed !== true) {
      const error = new ApiError(
        path + ' 失败：' + (result.message || result.errorMessage || short(result)),
        result.code,
        response.status,
      );
      if (isTokenError(error) || [401, 403].includes(Number(result.code))) {
        throw new SessionExpiredError(error.message);
      }
      throw error;
    }
    return result;
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (!cached || !cached.sessionId) return false;
    this.sessionId = String(cached.sessionId);
    this.encryptedSession = String(cached.encryptedSession || '');
    this.openId = String(cached.openId || '');
    return true;
  }

  async saveCache() {
    await this.a.cacheSet(
      'auth',
      {
        sessionId: this.sessionId,
        encryptedSession: this.encryptedSession,
        openId: this.openId,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.sessionId = '';
    this.encryptedSession = '';
    this.openId = '';
    await this.a.cacheDelete('auth');
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        url: MINI_API + '/user/pre/auth',
        headers: {
          'content-type': 'application/json',
          'User-Agent': USER_AGENT,
          Accept: 'application/json, text/plain, */*',
          Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
        },
        body: { code },
        timeoutMs: 25000,
      });
    } catch (error) {
      throw new ApiError('登录请求失败：' + (error.message || error), error.code, error.status);
    }

    const result = response.data || {};
    if (response.status !== 200 || String(result.ret) !== '1') {
      throw new ApiError(
        '登录失败 HTTP ' + response.status + '：' + short(result),
        result.ret,
        response.status,
      );
    }
    const info = result.data || {};
    this.sessionId = String(info.sessionId || '');
    this.encryptedSession = String(info.encryptedSession || '');
    this.openId = String(info.openId || '');
    if (!this.sessionId) {
      throw new ApiError('登录响应缺少 sessionId：' + short(result), result.ret, response.status);
    }
    await this.saveCache();
    this.a.ctx.log.info('登录成功，openId=' + (this.openId || '未知'));
  }

  async queryMember() {
    const member = await this.miniRequest('GET', '/member/info', { sessionId: this.sessionId });
    const base = await this.miniRequest('GET', '/member/baseInfo', { sessionId: this.sessionId }).catch(
      () => ({ data: {} }),
    );
    this.memberInfo = member.data || {};
    this.baseInfo = base.data || {};
    const userName = this.memberInfo.userName || this.baseInfo.userName || '未知';
    this.a.ctx.log.info(
      '用户：' +
        userName +
        '，积分：' +
        (this.memberInfo.pointAmount === undefined ? '未知' : this.memberInfo.pointAmount) +
        '，成长值：' +
        (this.memberInfo.growthValue === undefined ? '未知' : this.memberInfo.growthValue) +
        '，等级：' +
        (this.memberInfo.gradeCode || '未知'),
    );
    return this.memberInfo;
  }

  async queryEntrance() {
    const result = await this.miniRequest('GET', '/activity/signIn/entrance', {
      sessionId: this.sessionId,
    });
    const data = result.data || {};
    this.a.ctx.log.info(
      '签到入口：' +
        (data.signInIsStarted ? '已开启' : '未开启') +
        '，连续/累计天数：' +
        (data.signInDays === undefined ? '-' : data.signInDays),
    );
    return data;
  }

  /**
   * 从签到 H5 页发现当期活动 id（只读）。
   * 积木页把楼层配置直出在 HTML 里，签到楼层是 {"type":"SignIn","attr":{…}}，
   * 里面的 activityInfo.activityId 就是当期活动；顺带取 creditsAddActionId。
   */
  async discoverSignActivity() {
    try {
      const response = await this.a.request({
        method: 'GET',
        url: SIGN_PAGE,
        headers: {
          'User-Agent': H5_USER_AGENT,
          Accept: 'text/html,*/*',
          Referer: SIGN_PAGE,
        },
        responseType: 'text',
        timeoutMs: 25000,
      });
      const html = String(
        response.text || (typeof response.data === 'string' ? response.data : ''),
      );
      if (response.status !== 200 || !html) {
        this.a.ctx.log.warn('签到活动发现：页面不可读 HTTP ' + response.status + '，回落到内置 id');
        return;
      }
      const anchor = html.search(/"type"\s*:\s*"SignIn"/);
      if (anchor < 0) {
        this.a.ctx.log.warn('签到活动发现：页面里没有 SignIn 楼层，回落到内置 id');
        return;
      }
      const segment = html.slice(anchor, anchor + 2000);
      const idMatch = segment.match(/"activityInfo"\s*:\s*\{[^{}]*"activityId"\s*:\s*"(\d+)"/);
      const nameMatch = segment.match(/"activityName"\s*:\s*"((?:[^"\\]|\\.)*)"/);
      const actionMatch = segment.match(/"creditsAddActionId"\s*:\s*"([0-9a-f]{32})"/);
      if (!idMatch) {
        this.a.ctx.log.warn('签到活动发现：SignIn 楼层里没有 activityId，回落到内置 id');
        return;
      }
      this.signActivityId = idMatch[1];
      if (actionMatch) this.creditsAddActionId = actionMatch[1];
      const name = nameMatch ? nameMatch[1] : '';
      this.a.ctx.log.info('签到活动：' + (name || '未命名') + ' (activityId=' + this.signActivityId + ')');
    } catch (error) {
      this.a.ctx.log.warn('签到活动发现失败：' + (error.message || error) + '，回落到内置 id');
    }
  }

  async getSignDetail() {
    const result = await this.h5Request('GET', '/api/cn/oapi/marketing/cumulativeSignIn/getSignInDetail', {
      activityId: this.signActivityId,
      creditsAddActionId: this.creditsAddActionId,
      business: BUSINESS,
    });
    return result.data || {};
  }

  todayAward(detail = {}) {
    const today = todayText(this.a.ctx.time && this.a.ctx.time.now ? this.a.ctx.time.now() : new Date());
    const awards = Array.isArray(detail.baseAwards) ? detail.baseAwards : [];
    return awards.find((item) => String(item.signTime || '').slice(0, 10) === today) || awards[0] || {};
  }

  async querySignDetail() {
    const detail = await this.getSignDetail();
    this.signDetail = detail;
    const award = this.todayAward(detail);
    const signed = Number(award.status) === 1;
    this.a.ctx.log.info(
      '签到详情：' +
        (signed ? '今日已签' : '今日未签') +
        '，已签天数：' +
        (detail.signInDayNum === undefined ? 0 : detail.signInDayNum) +
        '，今日奖励：' +
        (award.awardValue === undefined ? '-' : award.awardValue) +
        (award.awardType === undefined ? '' : awardTypeName(award.awardType)),
    );
    return { detail, signed };
  }

  async signIn() {
    const { detail, signed } = await this.querySignDetail();
    if (signed) {
      return { ok: true, alreadyDone: true, message: '今日已签到', detail };
    }

    const result = await this.h5Request('POST', '/api/cn/oapi/marketing/cumulativeSignIn/signIn', {
      activityId: this.signActivityId,
      captchaCode: '',
      creditsAddActionId: this.creditsAddActionId,
      business: BUSINESS,
    });
    const data = result.data || {};
    if (data.receiveStatus === false) {
      const message = data.receiveFailMsg || result.message || '未知原因';
      if (/已签|已经签|签到过|重复|已完成/.test(String(message))) {
        const latest = await this.querySignDetail();
        return {
          ok: true,
          alreadyDone: true,
          message: '今日已签到',
          detail: latest.detail,
        };
      }
      return {
        ok: false,
        alreadyDone: false,
        message: '签到失败：' + message,
        detail,
      };
    }

    const gained = numeric(data.awardValue);
    const latest = await this.querySignDetail();
    return {
      ok: true,
      alreadyDone: false,
      message:
        '签到成功' +
        (data.awardValue === undefined || data.awardValue === null
          ? ''
          : '，获得 ' + data.awardValue + awardTypeName(data.awardType)),
      gained,
      detail: latest.detail,
    };
  }

  async execute() {
    await this.queryMember();
    await this.queryEntrance();
    await this.discoverSignActivity();
    const sign = await this.signIn();
    await this.queryMember();
    const balance = numeric(this.memberInfo.pointAmount);
    return {
      ...sign,
      balance,
      growthValue: numeric(this.memberInfo.growthValue),
      gradeCode: this.memberInfo.gradeCode || '',
      signInDays: numeric(this.signDetail && this.signDetail.signInDayNum),
      activityId: this.signActivityId,
    };
  }

  async run() {
    const cached = await this.loadCache();
    if (cached) {
      this.a.ctx.log.info('使用缓存会话');
      try {
        await this.queryMember();
      } catch (error) {
        if (!(error instanceof SessionExpiredError) && !isTokenError(error)) throw error;
        this.a.ctx.log.info('缓存会话失效，重新登录');
        await this.clearCache();
      }
    }

    if (!this.sessionId) await this.login();

    try {
      return await this.execute();
    } catch (error) {
      if (!(error instanceof SessionExpiredError) && !isTokenError(error)) throw error;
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
    const task = new OppoTask(adapter);
    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('OPPO 登录态失效：' + (error.message || 'session 已过期'));
      }
      throw error;
    }

    const balance = typeof result.balance === 'number' ? result.balance : null;
    if (balance !== null) {
      await ctx.points.sync({
        balance,
        estimated: false,
        rulesText: 'OPPO 会员每日签到获得积分，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics:
        balance === null
          ? undefined
          : {
              pointsAfter: balance,
              earned: typeof result.gained === 'number' ? result.gained : undefined,
            },
      data: {
        balance,
        growthValue: result.growthValue,
        gradeCode: result.gradeCode,
        signInDays: result.signInDays,
        activityId: result.activityId,
      },
    };
  },
  OppoTask,
  __test: { awardTypeName, isTokenError, numeric, todayText },
};
