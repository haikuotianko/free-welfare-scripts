'use strict';

/**
 * 谭木匠会员俱乐部小程序签到。
 *
 * 迁移自青龙脚本 tmj.js：
 *   - POST /wxAppLogin 用 wx code 换 mobileToken
 *   - 请求头 appid/token/ts/startTime/sign/X-TracedId 保持不变
 *   - sign = sha1(key1value1key2value2...)，key 按 "key+value" 字典序排序
 *   - 先查积分体系、签到活动，再查本月签到记录并签到
 *   - 未入会时仅 ctx.input.action === 'register' 才走手机号授权入会
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxc6f9e3b38b25b840';
const API_BASE = 'https://mall-mobile-v6.vecrp.com/mobile';
const PAGE_VERSION = '44';
const SECRET_KEY = 'R6WbJ830wNsEdjH9GumwKYiYxHz0K9QD';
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

/** 未入会。 */
class RegisterRequiredError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RegisterRequiredError';
    this.details = details || { action: 'register' };
  }
}

/** 自动入会失败。 */
class RegistrationError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RegistrationError';
    this.details = details || { action: 'register' };
  }
}

/** 原脚本签名：按 "key+value" 排序后拼接 key+value，再 sha1。 */
function signPayload(data) {
  const keys = Object.keys(data).sort((a, b) => {
    const left = `${a}${data[a]}`;
    const right = `${b}${data[b]}`;
    if (left > right) return 1;
    if (left < right) return -1;
    return 0;
  });
  return keys.map((key) => `${key}${data[key]}`).join('');
}

function sha1Hex(crypto, text) {
  return crypto.sha1(String(text));
}

function todayInfo() {
  const d = new Date();
  const y = d.getFullYear();
  const m = d.getMonth() + 1;
  const day = d.getDate();
  const pad = (n) => String(n).padStart(2, '0');
  return {
    year: y,
    month: m,
    day,
    today: `${y}-${pad(m)}-${pad(day)}`,
    startDate: `${y}-${m}-01`,
    endDate: `${y}-${m}-${new Date(y, m, 0).getDate()}`,
  };
}

function normalizeDate(value) {
  const text = String(value || '').slice(0, 10);
  const parts = text.split('-');
  if (parts.length !== 3) return text;
  return `${parts[0]}-${String(Number(parts[1])).padStart(2, '0')}-${String(Number(parts[2])).padStart(2, '0')}`;
}

/** 判断响应是否为 token 失效。 */
function isTokenError(error) {
  const code = String((error && error.code) || '');
  if (['401', '403'].includes(code)) return true;
  return /token|登录|授权|invalid|expire|过期|401|403/i.test(
    String((error && error.message) || error || ''),
  );
}

/** 判断是否今日已签到 / 重复签到。 */
function isAlreadyDone(message) {
  return /已签|重复|already/i.test(String(message || ''));
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function getRows(value) {
  if (Array.isArray(value)) return value;
  if (value && Array.isArray(value.data)) return value.data;
  if (value && Array.isArray(value.rows)) return value.rows;
  if (value && Array.isArray(value.records)) return value.records;
  if (value && Array.isArray(value.list)) return value.list;
  if (value && Array.isArray(value.integralSystemList)) return value.integralSystemList;
  return [];
}

class TmjTask {
  constructor(adapter, action) {
    this.a = adapter;
    this.action = String(action || '');
    this.token = '';
    this.shopId = '';
    this.shopName = '';
    this.integralAccount = '';
    this.integralAlias = '';
    this.systems = [];
    this.signActivityId = '';
    this.signTitle = '';
  }

  getHeaders(sign, ts) {
    return {
      'User-Agent': USER_AGENT,
      Referer: `https://servicewechat.com/${MINI_APP_ID}/${PAGE_VERSION}/page-frame.html`,
      Accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/json;charset=UTF-8',
      appid: MINI_APP_ID,
      token: this.token,
      ts: String(ts),
      startTime: String(ts),
      sign,
      'X-TracedId': this.a.ctx.crypto.uuid(),
    };
  }

  async request(apiPath, data = {}, method = 'GET') {
    const payload = data || {};
    const ts = Date.now();
    const signData =
      method === 'POST'
        ? { body: JSON.stringify(payload), secretKey: SECRET_KEY, ts }
        : { ...payload, secretKey: SECRET_KEY, ts };

    let response;
    try {
      response = await this.a.request({
        method,
        url: API_BASE + apiPath,
        headers: this.getHeaders(sha1Hex(this.a.ctx.crypto, signPayload(signData)), ts),
        query: method === 'GET' ? payload : undefined,
        body: method === 'GET' ? undefined : payload,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    const result = response.data && typeof response.data === 'object' ? response.data : {};
    if (response.status !== 200) {
      throw new ApiError(
        'HTTP ' + response.status + '：' + JSON.stringify(result).slice(0, 200),
        result.code,
        response.status,
      );
    }

    const success = result.success === true || String(result.code) === '0';
    if (!success) {
      const error = new ApiError(
        result.msg || result.message || JSON.stringify(result).slice(0, 200),
        result.code,
        response.status,
      );
      if (isTokenError(error)) throw new SessionExpiredError(error.message);
      throw error;
    }
    return result.result;
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (!cached || !cached.token) return false;
    this.token = String(cached.token);
    this.shopId = String(cached.shopId || '');
    this.shopName = String(cached.shopName || '');
    this.integralAccount = String(cached.integralAccount || '');
    this.integralAlias = String(cached.integralAlias || '');
    this.signActivityId = String(cached.signActivityId || '');
    this.signTitle = String(cached.signTitle || '');
    return true;
  }

  async saveCache() {
    if (!this.token) return;
    await this.a.cacheSet(
      'auth',
      {
        token: this.token,
        shopId: this.shopId,
        shopName: this.shopName,
        integralAccount: this.integralAccount,
        integralAlias: this.integralAlias,
        signActivityId: this.signActivityId,
        signTitle: this.signTitle,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    this.shopId = '';
    this.shopName = '';
    this.integralAccount = '';
    this.integralAlias = '';
    this.systems = [];
    this.signActivityId = '';
    this.signTitle = '';
    await this.a.cacheDelete('auth');
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const data = await this.request(
      '/wxAppLogin',
      {
        code,
        appid: MINI_APP_ID,
        shopId: null,
        envVersion: '',
        isEnterpriseWx: false,
        scene: '',
        referrerInfo: '',
      },
      'POST',
    );
    const token = String((data && data.mobileToken) || '');
    if (!token) throw new ApiError('登录响应未返回 mobileToken', undefined, 200);
    this.token = token;
    this.shopId = String((data && data.shopId) || '');
    this.shopName = String((data && data.shopName) || '');
    await this.saveCache();
    this.a.ctx.log.info('登录成功' + (this.shopName ? `，门店：${this.shopName}` : ''));
  }

  /** 登录响应没有 shopId 时，按小程序首页逻辑取一次当前门店。 */
  async ensureShop() {
    if (this.shopId) return;
    try {
      const data = await this.request(
        '/wxAppGetCommonData',
        { shopId: null, outShopId: null, latitude: 0, longitude: 0 },
        'POST',
      );
      const shopId = data && data.shopInfo && data.shopInfo.shopId;
      if (shopId) {
        this.shopId = String(shopId);
        this.shopName = String(data.shopInfo.shopName || this.shopName || '');
        await this.saveCache();
      }
    } catch (error) {
      this.a.ctx.log.warn('获取当前门店失败：' + (error.message || error));
    }
  }

  async ensureIntegralAccount(silent = false) {
    const data = await this.request('/activity/common/queryIntegralSystemList', {
      shopId: this.shopId,
      earnSpendType: 1,
    });
    this.systems = getRows(data);
    const first = this.systems[0] || null;
    if (first) {
      this.integralAccount = String(first.integralAccount || this.integralAccount || '');
      this.integralAlias = String(first.integralAlias || this.integralAlias || '');
    }
    if (!silent) {
      this.a.ctx.log.info(
        '积分体系：' +
          (first ? `${first.systemName || '未知'} ${first.integralAlias || ''}`.trim() : '未开通'),
      );
    }
    await this.saveCache();
    return this.systems;
  }

  async checkToken() {
    try {
      await this.ensureIntegralAccount(true);
      return true;
    } catch (error) {
      if (isTokenError(error)) return false;
      throw error;
    }
  }

  /** 手机号授权入会（仅 register 动作）。 */
  async register() {
    if (!this.shopId) await this.ensureShop();
    let phoneAuth;
    try {
      phoneAuth = await this.a.ctx.yyb.getPhoneAuth({ appId: MINI_APP_ID });
    } catch (error) {
      throw new RegistrationError(
        '获取手机号授权失败：' + (error && error.message ? error.message : String(error)),
        { action: 'register', step: 'getPhoneAuth' },
      );
    }

    const encryptedData = phoneAuth && String(phoneAuth.encryptedData || '');
    const iv = phoneAuth && String(phoneAuth.iv || '');
    if (!encryptedData || !iv) {
      throw new RegistrationError('YYB 未返回手机号 encryptedData/iv，无法自动入会', {
        action: 'register',
        step: 'getPhoneAuth',
        resultKeys: phoneAuth && typeof phoneAuth === 'object' ? Object.keys(phoneAuth) : [],
      });
    }

    try {
      await this.request(
        '/wxAppBindPhone',
        { shopId: this.shopId, encryptedData, iv },
        'POST',
      );
    } catch (error) {
      throw new RegistrationError('手机号入会失败：' + (error.message || error), {
        action: 'register',
        step: 'bindPhone',
        code: error.code,
      });
    }

    await this.ensureIntegralAccount(true);
    if (!this.systems.length) {
      throw new RegistrationError('已提交手机号，但积分体系仍为空，入会可能未完成', {
        action: 'register',
        step: 'verify',
      });
    }
    this.a.ctx.log.info('手机号入会成功');
  }

  async findSignActivity() {
    if (!this.integralAccount) await this.ensureIntegralAccount(true);
    const data = await this.request(
      '/activity/common/queryActivityList',
      {
        earnSpendType: 1,
        shopId: this.shopId,
        pageNo: 1,
        pageSize: 10,
        integralAccount: this.integralAccount,
        activityType: 3,
      },
      'POST',
    );
    const activities = getRows(data).filter(
      (item) => String(item.activityType) === '3' && item.activityId,
    );
    const activity =
      activities.find((item) => item.canJoin !== false) || activities[0];
    if (!activity || !activity.activityId) {
      throw new ApiError('未找到可参与的签到活动', undefined, 200);
    }
    this.signActivityId = String(activity.activityId);
    this.signTitle = String(activity.title || '每日签到');
    this.a.ctx.log.info('签到活动：' + this.signTitle);
    await this.saveCache();
  }

  async loadSignInfo() {
    if (!this.signActivityId) await this.findSignActivity();
    const data = await this.request('/activity/sign/loadActivityInfo', {
      activityId: this.signActivityId,
      source: 1,
      shopId: this.shopId,
    });
    this.signTitle = String((data && data.title) || this.signTitle);
    const integral =
      (data && data.integral) ??
      (data &&
        data.awardDescMobileList &&
        data.awardDescMobileList[0] &&
        data.awardDescMobileList[0].awardDescList &&
        data.awardDescMobileList[0].awardDescList[0] &&
        data.awardDescMobileList[0].awardDescList[0].integrationNum);
    this.a.ctx.log.info(
      `签到状态：${data && data.canJoin === false ? '不可参与' : '可参与'}，奖励 ${
        integral === undefined || integral === null ? '未知' : integral
      } 积分`,
    );
    await this.saveCache();
  }

  async queryMonthSign() {
    const date = todayInfo();
    return this.request(
      '/activity/sign/querySignInfoList',
      {
        activityId: this.signActivityId,
        startDate: date.startDate,
        endDate: date.endDate,
      },
      'POST',
    );
  }

  async doSign() {
    const date = todayInfo();
    try {
      const monthInfo = await this.queryMonthSign();
      const signedList = Array.isArray(monthInfo && monthInfo.signDateList)
        ? monthInfo.signDateList
        : [];
      if (signedList.some((item) => normalizeDate(item) === date.today)) {
        return {
          ok: true,
          alreadyDone: true,
          message: '今日已签到',
          gain: null,
          days: signedList.length,
        };
      }

      const data = await this.request(
        '/activity/sign/sign',
        {
          activityId: this.signActivityId,
          shopId: this.shopId,
          signDate: date.today,
        },
        'POST',
      );
      const integral = numeric((data && (data.integral ?? data.memberDayIntegral)) ?? null);
      let days = null;
      try {
        const after = await this.queryMonthSign();
        const afterList = Array.isArray(after && after.signDateList)
          ? after.signDateList
          : [];
        days = afterList.length;
      } catch (error) {
        this.a.ctx.log.warn('签到后查询本月记录失败：' + (error.message || error));
      }
      return {
        ok: true,
        alreadyDone: false,
        message: '签到成功' + (integral === null ? '' : `，获得 ${integral} 积分`),
        gain: integral,
        days,
      };
    } catch (error) {
      const message = String((error && error.message) || error);
      if (isAlreadyDone(message)) {
        return { ok: true, alreadyDone: true, message: '今日已签到', gain: null, days: null };
      }
      if (isTokenError(error)) throw error;
      return { ok: false, alreadyDone: false, message: '签到失败：' + message, gain: null, days: null };
    }
  }

  async queryPoints() {
    try {
      const data = await this.request('/customer/queryMyMember', {
        shopId: this.shopId,
        guideId: '',
        guideShopId: '',
      });
      const list = data && Array.isArray(data.list) ? data.list : [];
      const match = list.find((item) => String(item.account) === this.integralAccount);
      let balance = numeric(match && match.score);
      if (balance === null) balance = numeric(list[0] && list[0].score);
      if (balance !== null) return balance;
    } catch (error) {
      if (isTokenError(error)) throw error;
      this.a.ctx.log.warn('查询会员积分失败：' + (error.message || error));
    }
    const first = this.systems[0];
    return numeric(first && first.score);
  }

  async doTask() {
    await this.findSignActivity();
    await this.loadSignInfo();
    const sign = await this.doSign();
    const points = await this.queryPoints();
    await this.saveCache();
    return { ...sign, points };
  }

  async run() {
    const cached = await this.loadCache();
    if (cached) {
      this.a.ctx.log.info('使用缓存 token');
      if (!(await this.checkToken())) {
        this.a.ctx.log.info('缓存 token 失效，重新登录');
        await this.clearCache();
      }
    }

    if (!this.token) await this.login();
    await this.ensureShop();

    let systems = await this.ensureIntegralAccount();
    if (!systems.length) {
      if (this.action === 'register') {
        await this.register();
        systems = this.systems;
        if (!systems.length) {
          throw new RegistrationError('手机号入会后仍未查询到积分体系', {
            action: 'register',
            step: 'verify',
          });
        }
      } else {
        throw new RegisterRequiredError(
          '该微信号还未加入谭木匠会员俱乐部，可用 register 动作完成手机号授权入会',
          { action: 'register', step: 'queryIntegralSystemList' },
        );
      }
    }

    try {
      return await this.doTask();
    } catch (error) {
      if (!(error instanceof SessionExpiredError) && !isTokenError(error)) throw error;
      this.a.ctx.log.info('登录态失效，重新登录后重试一次');
      await this.clearCache();
      await this.login();
      await this.ensureShop();
      await this.ensureIntegralAccount(true);
      if (!this.systems.length) {
        throw new RegisterRequiredError('重新登录后仍未查询到积分体系，账号可能未入会', {
          action: 'register',
          step: 'queryIntegralSystemList',
        });
      }
      return this.doTask();
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const action = ctx.input && typeof ctx.input.action === 'string' ? ctx.input.action : '';
    const task = new TmjTask(adapter, action);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError || error instanceof RegistrationError) {
        throw ctx.manualRequired(error.message, { details: error.details || { action: 'register' } });
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    const balance = typeof result.points === 'number' ? result.points : null;
    if (balance !== null) {
      await ctx.points.sync({
        balance,
        estimated: false,
        rulesText: '谭木匠会员俱乐部签到得积分，具体以小程序积分规则为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: {
        ...(balance === null ? {} : { pointsAfter: balance }),
        ...(typeof result.gain === 'number' ? { earned: result.gain } : {}),
        ...(typeof result.days === 'number' ? { monthSignedDays: result.days } : {}),
      },
      data: {
        balance,
        gain: result.gain,
        monthSignedDays: result.days,
        shopName: task.shopName || null,
        integralAlias: task.integralAlias || null,
      },
    };
  },
  TmjTask,
  RegisterRequiredError,
  RegistrationError,
  SessionExpiredError,
  __test: { signPayload, sha1Hex, todayInfo, normalizeDate, isTokenError, isAlreadyDone, getRows },
};
