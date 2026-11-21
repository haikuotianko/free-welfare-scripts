'use strict';

/**
 * 大参林会员每日签到 + 种人参状态查询。
 *
 * 迁移自青龙脚本 dasenlin.js，保留原接口与 sign.do 签名：
 *   - 取码：adapter.getCode()
 *   - 请求：adapter.request()（ctx.http 白名单）
 *   - token/手机号缓存：adapter.cacheGet/cacheSet('auth')（按账号隔离）
 *   - 单账号：只处理 ctx.account
 *
 * 注意：签到参数必须放在查询串里；GET 请求的 body 不会发出去。
 */

const crypto = require('crypto');
const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx16ed9a8bbb188228';
const PAGE_VERSION = '992';
const CRM_BASE = 'https://crmweixin.dslbuy.com';
const ACT_BASE = 'https://dcapi.dslbuy.com/dc-biz-activity';
const SIGN_SALT = 'LYq76ucaPg2nsO7E';
const TEMPLATE_GINSENG = 200;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) MicroMessenger/3.9.12 MiniProgramEnv/Windows ' +
  'WindowsWechat/WMPF';
const CACHE_TTL_SECONDS = 7 * 86400;

const EP_LOGIN = '/member-center/entrance/registryByWeiXinCode';
const EP_SIGN_INFO = '/integralmall/signTemp/getByUser.do';
const EP_SIGN = '/integralmall/userSign/sign.do';
const EP_ACT_BY_STORE = '/applet/activity/selectActivityByStore';
const EP_GINSENG_LEVEL = '/applet/ginsengGameRecord/userLevelInfo';

/**
 * 纯函数：业务成功判定。
 *
 * @param {object} result 响应
 * @returns {boolean} 是否成功
 */
function isSuccess(result) {
  if (!result) return false;
  if ([200, 300, 999].includes(Number(result.status))) return true;
  return result.code === 'A0200' || result.resp_code === '0000';
}

/**
 * 纯函数：今天是否已签到。
 *
 * @param {object} result 签到响应
 * @returns {boolean} 是否已签到
 */
function isAlreadySigned(result) {
  const message = String(
    (result && (result.message || result.msg || result.resp_msg)) || '',
  );
  return (
    Number(result && result.status) === 1 ||
    /今日已签到|已签到|已经签到|重复/.test(message)
  );
}

/**
 * 纯函数：sign.do 的签名。
 *
 * @param {string} mobile 手机号
 * @param {number|string} timestamp 秒级时间戳
 * @returns {string} md5
 */
function buildSign(mobile, timestamp) {
  return crypto
    .createHash('md5')
    .update(String(mobile) + String(timestamp) + SIGN_SALT)
    .digest('hex')
    .toLowerCase();
}

/**
 * 纯函数：判断 signDate 是否是今天。
 *
 * @param {number|string} signDate 时间戳或日期字符串
 * @param {Date} [now] 当前时间
 * @returns {boolean} 是否今天
 */
function isSignedToday(signDate, now) {
  if (!signDate) return false;
  const date = new Date(Number(signDate) || signDate);
  if (Number.isNaN(date.getTime())) return false;
  const today = now || new Date();
  return (
    date.getFullYear() === today.getFullYear() &&
    date.getMonth() === today.getMonth() &&
    date.getDate() === today.getDate()
  );
}

/** token 失效错误。 */
class TokenExpiredError extends Error {}

/**
 * 单个账号的签到任务。
 */
class DasenlinTask {
  /**
   * @param {object} adapter 迁移适配器
   */
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.phone = '';
    this.signInfo = null;
  }

  get log() {
    return this.a.ctx.log;
  }

  /**
   * 发请求。GET 的业务参数全部放查询串，POST 放 JSON body。
   *
   * @param {{base?: string, method?: string, path: string, query?: object,
   *          body?: object, token?: string}} options
   * @returns {Promise<object>} 响应 JSON
   */
  async request(options) {
    const method = String(options.method || 'GET').toUpperCase();
    const base = options.base || CRM_BASE;

    const query = Object.assign({}, options.query || {});
    if (query.type === undefined) query.type = 1;
    if (options.token) query.mini_token = options.token;

    let body;
    if (method !== 'GET') {
      body = Object.assign({ type: 1 }, options.body || {});
      if (options.token) body.mini_token = options.token;
    }

    const response = await this.a.request({
      method,
      baseURL: base,
      path: options.path,
      query,
      body,
      headers: {
        'User-Agent': USER_AGENT,
        Referer:
          'https://servicewechat.com/' +
          MINI_APP_ID +
          '/' +
          PAGE_VERSION +
          '/page-frame.html',
        Accept: 'application/json, text/plain, */*',
        'Content-Type': 'application/json',
      },
      timeoutMs: 20000,
    });

    if (response.status !== 200) throw new Error('HTTP ' + response.status);
    return response.data && typeof response.data === 'object'
      ? response.data
      : {};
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
      { token: this.token, phone: this.phone },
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
      path: EP_LOGIN,
      body: { code, storeNo: '' },
    });

    if (!isSuccess(result)) {
      throw new Error(
        '登录失败：' +
          (result.message || result.msg || JSON.stringify(result).slice(0, 200)),
      );
    }

    const data = result.data || {};
    this.token = String(data.token || '');
    const crm = data.crmMemberInfo || {};
    this.member = crm;
    this.phone = String(
      crm.phone || crm.mobile || data.phone || data.mobile || '',
    );
    if (!this.token) throw new Error('登录未返回 token');

    await this.saveToken();
    this.log.info('登录成功');
  }

  /**
   * 查签到状态。
   *
   * @param {boolean} [verbose] 是否打印
   * @returns {Promise<object>} userSign
   */
  async getSignInfo(verbose) {
    const result = await this.request({
      path: EP_SIGN_INFO,
      token: this.token,
    });

    if (!isSuccess(result)) {
      if (
        Number(result.status) === 300 ||
        /请登录|token|登录/i.test(result.message || '')
      ) {
        throw new TokenExpiredError(result.message || 'token 失效');
      }
      throw new Error(result.message || '签到状态查询失败');
    }

    const data = result.data || result.datas || {};
    const userSign = data.result ? data.result.userSign || {} : data.userSign || {};
    const member = data.member || {};
    const miniUser = data.miniUser || {};
    this.phone =
      this.phone || member.phone || member.mobile || miniUser.mobile || '';

    if (verbose) {
      const signed = isSignedToday(userSign.signDate);
      this.log.info(
        '会员：' +
          (member.name || miniUser.name || '未知') +
          '，连续 ' +
          (userSign.successionDay || userSign.signDay || 0) +
          ' 天' +
          '，今日' +
          (signed ? '已签' : '未签'),
      );
    }
    this.signInfo = userSign;
    return userSign;
  }

  /**
   * 签到。
   *
   * @returns {Promise<{ok: boolean, message: string, alreadyDone?: boolean}>} 结果
   */
  async signIn() {
    const userSign =
      (this.signInfo && this.signInfo.userSign) || this.signInfo || {};
    if (isSignedToday(userSign.signDate)) {
      return { ok: true, alreadyDone: true, message: '今日已签到' };
    }

    if (!this.phone) {
      return {
        ok: false,
        message: '未取到会员手机号，sign.do 需要手机号签名',
      };
    }

    const timestamp = Math.round(Date.now() / 1000);
    const result = await this.request({
      path: EP_SIGN,
      token: this.token,
      query: {
        mobile: this.phone,
        timestamp,
        sign: buildSign(this.phone, timestamp),
        storeNo: '',
      },
    });

    if (isAlreadySigned(result)) {
      return { ok: true, alreadyDone: true, message: '今日已签到' };
    }
    if (!isSuccess(result)) {
      const message = result.message || result.msg || '签到失败';
      if (/300|311|token|登录|请登录/i.test(message)) {
        throw new TokenExpiredError(message);
      }
      return { ok: false, message };
    }

    const data = result.data || {};
    if (data.yearPointFull) {
      return {
        ok: true,
        message: '签到成功，本年签到积分已达上限',
        data: { yearPointFull: true },
      };
    }
    const integral = data.integral;
    return {
      ok: true,
      message:
        '签到成功' +
        (integral !== undefined && integral !== '' && integral !== '0'
          ? '，获得 ' + integral + ' 积分'
          : ''),
      data: integral === undefined ? undefined : { integral },
    };
  }

  /**
   * 种人参：只读活动状态，不代浇水。
   *
   * @returns {Promise<void>}
   */
  async ginseng() {
    try {
      const activity = await this.request({
        base: ACT_BASE,
        path: EP_ACT_BY_STORE,
        token: this.token,
        query: { templateId: TEMPLATE_GINSENG },
      });
      if (!isSuccess(activity)) {
        this.log.warn('种人参：活动查询失败');
        return;
      }
      const info = activity.datas || activity.data || {};
      if (!info.activityId) {
        this.log.info('种人参：未发现活动');
        return;
      }
      if (Number(info.effectStatus) !== 1) {
        this.log.info('种人参：活动未在进行中');
        return;
      }

      const detail = await this.request({
        base: ACT_BASE,
        path: EP_GINSENG_LEVEL,
        token: this.token,
        query: { activityId: info.activityId },
      });
      if (!isSuccess(detail)) {
        this.log.warn('种人参：成长状态查询失败');
        return;
      }
      const data = detail.datas || detail.data || {};
      if (data.neverJoin === true || data.joinActivity === false) {
        this.log.info('种人参：尚未参与，请先在小程序进入一次活动');
        return;
      }

      const drip = Number(data.dripTotal || 0);
      const need = Number(data.dripThreshold || 0);
      this.log.info(
        '种人参：Lv' +
          (data.level || '?') +
          '，已浇水 ' +
          (data.wateringTimes || 0) +
          ' 次' +
          '，水滴 ' +
          drip +
          (need ? '/' + need : ''),
      );
      if (need && drip >= need) {
        this.log.info('水滴已够浇 ' + Math.floor(drip / need) + ' 次，请到小程序里点浇水');
      }
    } catch (error) {
      this.log.warn('种人参查询失败：' + (error.message || error));
    }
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
      this.phone = String(cached.phone || '');
      this.log.info('使用缓存 token');
    }

    let result;
    try {
      if (!this.token) await this.login();
      await this.getSignInfo(true);
      result = await this.signIn();
    } catch (error) {
      if (!(error instanceof TokenExpiredError)) throw error;
      this.log.warn('token 失效，重新登录后重试一次');
      this.token = '';
      this.phone = '';
      await this.login();
      try {
        await this.getSignInfo(true);
        result = await this.signIn();
      } catch (retryError) {
        if (retryError instanceof TokenExpiredError) {
          throw this.a.ctx.authExpired(retryError.message);
        }
        throw retryError;
      }
    }

    await this.ginseng();
    return result;
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new DasenlinTask(adapter);
    const result = await task.run();

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      data: result.data,
    };
  },
  DasenlinTask,
  TokenExpiredError,
  isSuccess,
  __test: {
    isSuccess,
    isAlreadySigned,
    buildSign,
    isSignedToday,
  },
};
