'use strict';

/**
 * 好人家（微盟）每日签到。
 *
 * 迁移自青龙脚本 hrj.js，保留微盟接口、X-WX-Token 头和业务包结构：
 *   - 取码：adapter.getCode()
 *   - 请求：adapter.request()（ctx.http 白名单）
 *   - 会话缓存：adapter.cacheGet/cacheSet('auth')（按账号隔离）
 *   - 单账号：只处理 ctx.account
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx160c589739c6f8b0';
const API_HOST = 'https://xapi.weimob.com';
const API_BASE = API_HOST + '/api3';
const PAGE_VERSION = '116';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) MicroMessenger/3.9.12 MiniProgramEnv/Windows ' +
  'WindowsWechat/WMPF';
const CACHE_TTL_SECONDS = 7 * 86400;

const FORM_BASIC_INFO = {
  bosId: '4021565647273',
  cid: '505934273',
  productInstanceId: '8689235273',
  tcode: 'weimob',
  vid: '6015869513273',
};

const ONECRM_BASIC_INFO = {
  bosId: '4021565647273',
  cid: '505934273',
  productId: 146,
  productInstanceId: '8689224273',
  tcode: 'weimob',
  vid: '6015869513273',
};

const EXTEND_INFO = {
  analysis: [],
  bosTemplateId: 1000002218,
  childTemplateIds: [
    { customId: 90004, version: 'crm@0.1.90' },
    { customId: 90002, version: 'ec@84.0' },
    { customId: 90006, version: 'hudong@0.0.251' },
    { customId: 90008, version: 'cms@0.0.529' },
    { customId: 90070, version: '1.0.19y' },
  ],
  quickdeliver: { enable: false },
  wxTemplateId: 8169,
  youshu: { enable: false },
  source: 1,
  channelsource: 1,
  mpScene: 1001,
};

/**
 * 把奖励数组拼成文本。
 *
 * @param {Array} items [{key,value}]
 * @returns {string} 奖励文本
 */
function rewardText(items) {
  if (!Array.isArray(items) || items.length === 0) return '';
  return items.map((item) => (item.key || '奖励') + (item.value || '')).join(' ');
}

/**
 * 纯函数：解释签到结果。
 *
 * @param {{ok: boolean, data?: object, message?: string}} result 结果
 * @returns {{action: 'success'|'duplicate'|'failed', message: string}}
 */
function interpretSignResult(result) {
  if (result && result.ok) {
    const data = result.data && typeof result.data === 'object' ? result.data : {};
    const rewards = [rewardText(data.fixedReward), rewardText(data.extraReward)]
      .filter(Boolean)
      .join(' ');
    return {
      action: 'success',
      message: '签到成功' + (rewards ? '：' + rewards : ''),
    };
  }

  const message = String((result && result.message) || '未知错误');
  if (/已签|重复|今日已|60070013000332/.test(message)) {
    return { action: 'duplicate', message: '今日已签到' };
  }
  return { action: 'failed', message };
}

/** token 失效错误。 */
class TokenExpiredError extends Error {}

/**
 * 单个账号的签到任务。
 */
class HrjTask {
  /**
   * @param {object} adapter 迁移适配器
   */
  constructor(adapter) {
    this.a = adapter;
    this.session = {};
  }

  get log() {
    return this.a.ctx.log;
  }

  /**
   * 发 JSON POST 请求。
   *
   * @param {string} url 完整地址
   * @param {object} body 请求体
   * @param {object} headers 额外请求头
   * @returns {Promise<{status: number, data: object}>} 响应
   */
  async postJson(url, body, headers) {
    const response = await this.a.request({
      method: 'POST',
      url,
      headers: Object.assign(
        {
          'Content-Type': 'application/json',
          'User-Agent': USER_AGENT,
        },
        headers || {},
      ),
      body: body || {},
      timeoutMs: 20000,
    });

    const data =
      response.data && typeof response.data === 'object' ? response.data : {};
    return { status: response.status, data };
  }

  /**
   * 登录，保存 token 和 wid。
   *
   * @returns {Promise<void>}
   */
  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const body = {
      appid: MINI_APP_ID,
      basicInfo: Object.assign({}, FORM_BASIC_INFO),
      env: 'production',
      extendInfo: Object.assign({}, EXTEND_INFO),
      is_pre_fetch_open: true,
      parentVid: 0,
      pid: '',
      storeId: '',
      code,
      queryAuthConfig: true,
    };
    delete body.basicInfo.productInstanceId;

    const result = await this.postJson(API_HOST + '/fe/mapi/user/loginX', body, {
      Referer:
        'https://servicewechat.com/' +
        MINI_APP_ID +
        '/' +
        PAGE_VERSION +
        '/page-frame.html',
      'weimob-bosId': FORM_BASIC_INFO.bosId,
      'weimob-cid': FORM_BASIC_INFO.cid,
    });

    if (result.status !== 200 || Number(result.data.errcode) !== 0) {
      const payload = result.data || {};
      throw new Error(payload.errmsg || payload.errormsg || 'HTTP ' + result.status);
    }

    this.session =
      result.data.data && typeof result.data.data === 'object'
        ? result.data.data
        : {};
    if (!this.session.token) throw new Error('登录未返回 token');
    await this.saveToken();
    this.log.info('登录成功');
  }

  /**
   * 缓存会话字段。
   *
   * @returns {Promise<void>}
   */
  async saveToken() {
    if (!this.session.token) return;
    await this.a.cacheSet(
      'auth',
      Object.assign({}, this.session),
      CACHE_TTL_SECONDS,
    );
  }

  /**
   * 当前会话的 wid，业务请求包里要用。
   *
   * @returns {string} wid
   */
  get wid() {
    return String(this.session.wid || '');
  }

  /**
   * 业务请求的公共包装。
   *
   * @param {object} data 额外字段
   * @returns {object} 请求体
   */
  buildBody(data) {
    return Object.assign(
      {
        appid: MINI_APP_ID,
        basicInfo: Object.assign({}, ONECRM_BASIC_INFO),
        extendInfo: Object.assign({}, EXTEND_INFO),
        i18n: { language: 'zh', timezone: '8' },
      },
      data || {},
    );
  }

  /**
   * 调微盟业务接口。
   *
   * @param {string} apiPath 路径
   * @param {object} data 额外字段
   * @returns {Promise<object>} data
   */
  async request(apiPath, data) {
    const result = await this.postJson(API_BASE + apiPath, this.buildBody(data), {
      'X-WX-Token': this.session.token || '',
      Referer:
        'https://servicewechat.com/' +
        MINI_APP_ID +
        '/' +
        PAGE_VERSION +
        '/page-frame.html',
      'weimob-bosId': ONECRM_BASIC_INFO.bosId,
      'weimob-pid': 'N/A',
    });

    if (result.status !== 200) throw new Error('HTTP ' + result.status);
    if (String(result.data.errcode) !== '0') {
      const error = new Error(
        result.data.errmsg || '接口错误：' + (result.data.errcode || 'unknown'),
      );
      if (
        /token|登录|授权|invalid|expire|过期|1041|401|403/i.test(error.message)
      ) {
        throw new TokenExpiredError(error.message);
      }
      throw error;
    }
    return result.data.data;
  }

  /**
   * 签到活动公共信息。
   *
   * @param {boolean} [silent] 是否静默
   * @returns {Promise<object>} 签到信息
   */
  async signMainInfo(silent) {
    const data = await this.request(
      '/onecrm/mactivity/sign/misc/sign/activity/c/signMainInfo',
      { customInfo: this.customInfo() },
    );
    if (!silent) {
      this.log.info(
        '签到状态：' + (data && data.hasSign ? '今日已签' : '今日未签'),
      );
    }
    return data || {};
  }

  /**
   * 业务包里的 customInfo。
   *
   * @param {object} [extra] 额外字段
   * @returns {object} customInfo
   */
  customInfo(extra) {
    return Object.assign(
      {},
      ONECRM_BASIC_INFO,
      { source: 0, wid: this.wid },
      extra || {},
    );
  }

  /**
   * 签到。
   *
   * @returns {Promise<{ok: boolean, message: string, alreadyDone?: boolean, data?: object}>} 结果
   */
  async sign() {
    try {
      const info = await this.signMainInfo();
      if (info.hasSign) {
        return { ok: true, alreadyDone: true, message: '今日已签到' };
      }

      const data = await this.request(
        '/onecrm/mactivity/sign/misc/sign/activity/core/c/sign',
        { customInfo: this.customInfo() },
      );
      const outcome = interpretSignResult({ ok: true, data });
      return { ok: true, message: outcome.message, data };
    } catch (error) {
      if (error instanceof TokenExpiredError) throw error;
      const outcome = interpretSignResult({ ok: false, message: error.message });
      if (outcome.action === 'duplicate') {
        return { ok: true, alreadyDone: true, message: outcome.message };
      }
      return { ok: false, message: outcome.message };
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
      this.session = cached;
      this.log.info('使用缓存 token');
      try {
        await this.signMainInfo(true);
      } catch (error) {
        if (!(error instanceof TokenExpiredError)) throw error;
        this.log.info('缓存 token 失效，重新登录');
        this.session = {};
      }
    }

    if (!this.session.token) await this.login();

    try {
      return await this.sign();
    } catch (error) {
      if (!(error instanceof TokenExpiredError)) throw error;
      this.log.warn('token 失效，重新登录后重试一次');
      this.session = {};
      await this.login();
      try {
        return await this.sign();
      } catch (retryError) {
        if (retryError instanceof TokenExpiredError) {
          throw this.a.ctx.authExpired(retryError.message);
        }
        throw retryError;
      }
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new HrjTask(adapter);
    const result = await task.run();

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      data: result.data,
    };
  },
  HrjTask,
  TokenExpiredError,
  __test: {
    rewardText,
    interpretSignResult,
  },
};
