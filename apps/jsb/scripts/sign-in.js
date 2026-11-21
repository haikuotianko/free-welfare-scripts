'use strict';

/**
 * 杰士邦会员中心（新版有赞店铺）每日签到。
 *
 * 新 AppID：wxacda8953c4c431bc（旧版 wx5966681b4a895dee 已不再使用）
 * 店铺：shop255245.youzan.com，实际 kdt_id=641431
 *
 * 登录：POST /wscshop/weapp/authorize.json
 *   body { appId, clientBiz: "weapp_wsc", kdt_id, version, code }
 *   返回 data.access_token / data.kdt_id / data.mobile
 * 签到配置：GET /wscump/checkin/check-in-info.json
 * 签到活动：GET /wscump/checkin/get_activity_by_yzuid_v2.json?checkinId=
 * 执行签到：GET /wscump/checkin/checkinV2.json?checkinId=
 *
 * 所有接口都在 query 带 access_token、kdt_id、app_id。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxacda8953c4c431bc';
const BASE_URL = 'https://h5.youzan.com';
const CLIENT_BIZ = 'weapp_wsc';
const DEFAULT_KDT_ID = '641431';
const PAGE_VERSION = '49';
const CACHE_KEY = 'auth';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) MicroMessenger/7.0.20.1781 MiniProgramEnv/Windows WindowsWechat/WMPF';

const EP_LOGIN = '/wscshop/weapp/authorize.json';
const EP_CHECKIN_INFO = '/wscump/checkin/check-in-info.json';
const EP_ACTIVITY = '/wscump/checkin/get_activity_by_yzuid_v2.json';
const EP_SIGN = '/wscump/checkin/checkinV2.json';

class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

class RegisterRequiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RegisterRequiredError';
  }
}

function short(value, max = 260) {
  let text = '';
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch (error) {
    text = String(value || '');
  }
  text = text.replace(
    /("(?:access_token|refresh_token|session_id|open_id|union_id|mobile|buyer_id|user_id|platform_fans_id|yz_user_id)"\s*:\s*")[^"]*"/gi,
    '$1***"',
  );
  return text.length > max ? text.slice(0, max) + '...' : text;
}

function maskPhone(phone) {
  return String(phone || '').replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');
}

function unwrap(body) {
  return body && body.data && typeof body.data === 'object' ? body.data : body || {};
}

function isAuthMessage(message) {
  return /access_token|token|登录|未授权|未登录|失效|过期|重新登录|session/i.test(
    String(message || ''),
  );
}

function isRegisterMessage(message) {
  return /未注册|请先注册|绑定手机|手机号|会员|授权/.test(String(message || ''));
}

class JsbYzTask {
  constructor(adapter) {
    this.a = adapter;
    this.accessToken = '';
    this.kdtId = DEFAULT_KDT_ID;
    this.nickName = '';
    this.mobile = '';
    this.sessionId = '';
    this.fromCache = false;
  }

  headers() {
    return {
      'content-type': 'application/json',
      Accept: 'application/json, text/plain, */*',
      'User-Agent': USER_AGENT,
      Referer: `https://servicewechat.com/${MINI_APP_ID}/${PAGE_VERSION}/page-frame.html`,
      Origin: BASE_URL,
      'Extra-Data': JSON.stringify({
        is_weapp: 1,
        sid: this.sessionId,
        version: PAGE_VERSION,
        client: 'weapp',
      }),
    };
  }

  authQuery(extra = {}) {
    return {
      access_token: this.accessToken,
      kdt_id: this.kdtId,
      app_id: MINI_APP_ID,
      store_id: '',
      ...extra,
    };
  }

  async request(apiPath, { method = 'GET', query, body } = {}) {
    let response;
    try {
      response = await this.a.request({
        method,
        url: BASE_URL + apiPath,
        headers: this.headers(),
        query,
        body,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }
    if (response.status !== 200) {
      throw new ApiError(
        apiPath + ' HTTP ' + response.status + '：' + short(response.data || response.text),
        undefined,
        response.status,
      );
    }
    return response.data || {};
  }

  async loadCache() {
    const cached = await this.a.cacheGet(CACHE_KEY, null);
    if (!cached || !cached.accessToken) return false;
    this.accessToken = String(cached.accessToken);
    this.kdtId = String(cached.kdtId || DEFAULT_KDT_ID);
    this.nickName = String(cached.nickName || '');
    this.mobile = String(cached.mobile || '');
    this.sessionId = String(cached.sessionId || '');
    return true;
  }

  async saveCache() {
    if (!this.accessToken) return;
    await this.a.cacheSet(
      CACHE_KEY,
      {
        accessToken: this.accessToken,
        kdtId: this.kdtId,
        nickName: this.nickName,
        mobile: this.mobile,
        sessionId: this.sessionId,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.accessToken = '';
    this.kdtId = DEFAULT_KDT_ID;
    this.nickName = '';
    this.mobile = '';
    this.sessionId = '';
    await this.a.cacheDelete(CACHE_KEY);
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const result = await this.request(EP_LOGIN, {
      method: 'POST',
      body: {
        appId: MINI_APP_ID,
        clientBiz: CLIENT_BIZ,
        kdt_id: this.kdtId,
        version: PAGE_VERSION,
        code,
      },
    });
    if (Number(result.code) !== 0) {
      const message = String(result.msg || result.message || short(result));
      if (isRegisterMessage(message)) throw new RegisterRequiredError(message);
      throw new ApiError('登录失败：' + message, result.code);
    }
    const data = unwrap(result);
    this.accessToken = String(data.access_token || '');
    this.kdtId = String(data.kdt_id || DEFAULT_KDT_ID);
    this.nickName = String(data.nick_name || data.nickName || '');
    this.mobile = String(data.mobile || '');
    this.sessionId = String(data.session_id || data.sessionId || '');
    if (!this.accessToken) {
      throw new ApiError('登录未返回 access_token：' + short(result));
    }
    await this.saveCache();
    this.a.ctx.log.info(
      '登录成功' +
        (this.nickName ? '：' + this.nickName : '') +
        (this.mobile ? ' ' + maskPhone(this.mobile) : ''),
    );
  }

  async ensureLogin() {
    if (await this.loadCache()) {
      this.fromCache = true;
      this.a.ctx.log.info('使用缓存 access_token');
      return;
    }
    await this.login();
  }

  async checkinInfo() {
    const result = await this.request(EP_CHECKIN_INFO, { query: this.authQuery() });
    if (Number(result.code) !== 0) {
      const message = String(result.msg || result.message || short(result));
      if (isAuthMessage(message)) throw new SessionExpiredError(message);
      throw new ApiError('获取签到配置失败：' + message, result.code);
    }
    const data = unwrap(result);
    const checkinId = data.checkInId || data.checkinId;
    if (!checkinId) throw new ApiError('签到配置未返回 checkInId：' + short(result));
    return String(checkinId);
  }

  async activity(checkinId) {
    const result = await this.request(EP_ACTIVITY, {
      query: this.authQuery({ checkinId }),
    });
    if (Number(result.code) !== 0) {
      const message = String(result.msg || result.message || short(result));
      if (isAuthMessage(message)) throw new SessionExpiredError(message);
      throw new ApiError('获取签到活动失败：' + message, result.code);
    }
    return unwrap(result);
  }

  async sign(checkinId) {
    const result = await this.request(EP_SIGN, {
      query: this.authQuery({ checkinId }),
    });
    const payload = unwrap(result);
    const success = result.success === true || payload.success === true;
    const message = String(
      result.msg || result.message || payload.msg || payload.message || '',
    );
    if (!success) {
      if (isAuthMessage(message)) throw new SessionExpiredError(message);
      if (isRegisterMessage(message)) throw new RegisterRequiredError(message);
      if (/已签|签到过|重复|今天.*签/.test(message)) {
        return { ok: true, alreadyDone: true, message: '今日已签到' };
      }
      throw new ApiError('签到失败：' + (message || short(result)), result.code);
    }
    const data = payload;
    const rewardList =
      (data.deservedRewards && data.deservedRewards.list) ||
      data.rewardList ||
      data.list ||
      [];
    const rewards = Array.isArray(rewardList)
      ? rewardList
          .map((item) => {
            if (typeof item === 'string') return item;
            if (item && item.desc) {
              return typeof item.desc === 'string'
                ? item.desc
                : [item.desc.left, item.desc.middle, item.desc.right].filter(Boolean).join('');
            }
            return item && (item.name || item.prizeName || '');
          })
          .filter(Boolean)
      : [];
    return {
      ok: true,
      alreadyDone: false,
      message:
        '签到成功' +
        (rewards.length ? '：' + rewards.join('，') : '') +
        (data.continuesDay ? '，连续 ' + data.continuesDay + ' 天' : ''),
      rewards,
      continuesDay: data.continuesDay ?? null,
    };
  }

  async run() {
    await this.ensureLogin();
    let checkinId;
    let detail;
    try {
      checkinId = await this.checkinInfo();
      detail = await this.activity(checkinId);
    } catch (error) {
      if (error instanceof SessionExpiredError && this.fromCache) {
        this.a.ctx.log.info('缓存登录态失效，重新登录后重试');
        await this.clearCache();
        await this.login();
        this.fromCache = false;
        checkinId = await this.checkinInfo();
        detail = await this.activity(checkinId);
      } else {
        throw error;
      }
    }

    if (detail.isOpen === false) {
      return { ok: false, message: '签到活动已结束，脚本停用' };
    }
    if (detail.isCheckin === true) {
      return {
        ok: true,
        alreadyDone: true,
        message:
          '今日已签到' +
          (detail.continuesDay ? '，连续 ' + detail.continuesDay + ' 天' : ''),
        checkinId,
      };
    }

    const result = await this.sign(checkinId);
    return { ...result, checkinId };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new JsbYzTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired(
          '杰士邦账号未完成注册/手机号绑定：' + error.message,
          { details: { action: 'register' } },
        );
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('杰士邦登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      data: {
        checkinId: result.checkinId || null,
        rewards: result.rewards || [],
        continuesDay: result.continuesDay ?? null,
      },
    };
  },
  JsbYzTask,
  __test: { unwrap, isAuthMessage, isRegisterMessage, short },
};
