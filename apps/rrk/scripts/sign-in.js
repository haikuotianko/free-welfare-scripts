'use strict';

/**
 * 红人通告（wxf906d2ade27aaf00）每日签到。
 *
 * 新包接口（https://api.hongren.cc/api/）：
 *   - POST login/wxminiapp/get_tmp_token   { code } -> token
 *   - POST login/wxminiapp/login_by_token  { token, ... } -> is_reg / reg_id / s_id
 *   - POST sign                            {} -> 签到 +1 金币
 *   - POST coin/index/wxminiapp            {} -> coin 金币余额
 *   - POST user/user_index                 {} -> issign / user_info
 *
 * 请求体统一带 s_id、version、platform、timestamp；登录返回的 s_id 就是会话。
 * 未注册时 login_by_token 返回 is_reg=0 和 reg_id，需要先跑 register.js。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxf906d2ade27aaf00';
const API_BASE = 'https://api.hongren.cc/api';
const VERSION = '3.7.1';
const PLATFORM = 'hrtg_wxminapp_windows';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) ' +
  'NetType/WIFI MiniProgramEnv/Windows WindowsWechat/WMPF';

const EP_TMP_TOKEN = '/login/wxminiapp/get_tmp_token';
const EP_LOGIN = '/login/wxminiapp/login_by_token';
const EP_BIND_PHONE = '/login/wxminiapp/bind_phone';
const EP_USER_INDEX = '/user/user_index';
const EP_USER_INFO_GET = '/user/user_info/get';
const EP_USER_INFO_SET = '/user/user_info/set';
const EP_SIGN = '/sign';
const EP_COIN = '/coin/index/wxminiapp';

class ApiError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'ApiError';
    this.details = details || {};
  }
}

class NotRegisteredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NotRegisteredError';
  }
}

class ProfileIncompleteError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProfileIncompleteError';
  }
}

class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

function short(value, max = 300) {
  const text = typeof value === 'string' ? value : JSON.stringify(value || {});
  return text.length > max ? text.slice(0, max) + '...' : text;
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function maskPhone(value) {
  const text = String(value || '');
  return /^\d{11}$/.test(text) ? text.replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2') : text;
}

function isAlreadySigned(message) {
  return /已签|已经签|重复|今日.*签|今天.*签|签过/.test(String(message || ''));
}

function isSessionExpired(status, message) {
  return (
    Number(status) === -998 ||
    Number(status) === -999 ||
    /登录状态已过期|请重新登录|token.*(?:失效|过期)/i.test(String(message || ''))
  );
}

function isProfileIncomplete(status, message) {
  return Number(status) === -995 || /信息不完善|完善资料|待完善资料/.test(String(message || ''));
}

class RrkTask {
  constructor(adapter) {
    this.a = adapter;
    this.tmpToken = '';
    this.regId = '';
    this.sId = '';
    this.isReg = false;
  }

  async post(apiPath, body) {
    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        url: API_BASE + apiPath,
        headers: {
          'User-Agent': USER_AGENT,
          'Content-Type': 'application/json',
          Accept: '*/*',
          Referer: `https://servicewechat.com/${MINI_APP_ID}/${VERSION}/page-frame.html`,
        },
        body: {
          s_id: this.sId,
          version: VERSION,
          platform: PLATFORM,
          timestamp: Date.now(),
          ...(body || {}),
        },
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError(`${apiPath} 请求失败：${error.message || error}`, {
        path: apiPath,
        cause: String(error && error.code),
      });
    }

    const data = response.data !== undefined ? response.data : response.text;
    let payload = data;
    if (typeof payload === 'string') {
      try {
        payload = JSON.parse(payload);
      } catch {
        throw new ApiError(`${apiPath} 返回非 JSON：${short(payload)}`, {
          path: apiPath,
          status: response.status,
        });
      }
    }
    if (!payload || typeof payload !== 'object') {
      throw new ApiError(`${apiPath} 返回空结果`, {
        path: apiPath,
        status: response.status,
      });
    }
    const outerCode = String(payload.code ?? '');
    if (outerCode !== '200' && outerCode !== '0') {
      throw new ApiError(`${apiPath} 外层错误：${short(payload)}`, {
        path: apiPath,
        status: response.status,
        code: payload.code,
      });
    }
    const result = payload.result && typeof payload.result === 'object' ? payload.result : payload;
    return { ...result, __outer: payload };
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const tmp = await this.post(EP_TMP_TOKEN, { code, s_id: '' });
    const tmpToken = tmp && tmp.data && tmp.data.token;
    if (Number(tmp.status) !== 1 || !tmpToken) {
      throw new ApiError('获取登录临时 token 失败：' + short(tmp), { step: 'getTmpToken' });
    }
    this.tmpToken = String(tmpToken);

    const login = await this.post(EP_LOGIN, {
      token: this.tmpToken,
      avatarUrl: '',
      nickName: '',
      brand: 'microsoft',
      model: 'PC',
      system: 'Windows',
      s_id: '',
    });
    const data = login && login.data && typeof login.data === 'object' ? login.data : {};
    if (data.s_id) {
      this.sId = String(data.s_id);
      this.isReg = Number(data.is_reg) === 1;
      this.a.ctx.log.info('登录成功');
      return { ...data, status: login.status, message: login.message };
    }
    if (isSessionExpired(login.status, login.message)) {
      throw new SessionExpiredError(login.message || '登录态失效');
    }
    if (Number(login.status) === 1 && Number(data.is_reg) === 0) {
      this.regId = String(data.reg_id || '');
      throw new NotRegisteredError(login.message || '微信账号还未注册红人通告');
    }
    throw new ApiError('登录失败：' + short(login), { step: 'loginByToken' });
  }

  async userIndex() {
    const res = await this.post(EP_USER_INDEX, {});
    if (Number(res.status) === 1 && res.data) return res.data;
    if (isProfileIncomplete(res.status, res.message)) {
      throw new ProfileIncompleteError(res.message || '资料未完善');
    }
    if (isSessionExpired(res.status, res.message)) {
      throw new SessionExpiredError(res.message || '登录态失效');
    }
    throw new ApiError('获取用户信息失败：' + short(res), { step: 'userIndex' });
  }

  async getProfile() {
    const res = await this.post(EP_USER_INFO_GET, {});
    if (Number(res.status) === 1 && res.data) return res.data;
    if (isSessionExpired(res.status, res.message)) {
      throw new SessionExpiredError(res.message || '登录态失效');
    }
    throw new ApiError('获取资料失败：' + short(res), { step: 'getProfile' });
  }

  defaultProfile() {
    const nickname = String(this.a.account.remark || '微信用户').trim().slice(0, 5) || '微信用户';
    return {
      nickname,
      sex: 1,
      birthday: '1990-01-01',
      identity: '1',
      province: '110000',
      city: '110100',
      area: '110101',
      province_name: '北京市',
      city_name: '北京市',
      area_name: '东城区',
      avatar: '',
    };
  }

  profileMissing(profile) {
    return (
      !profile ||
      !String(profile.nickname || '').trim() ||
      !Number(profile.sex) ||
      !profile.birthday ||
      !profile.identity ||
      !Number(profile.province) ||
      !Number(profile.city) ||
      !Number(profile.area)
    );
  }

  async setProfile() {
    const body = this.defaultProfile();
    const res = await this.post(EP_USER_INFO_SET, body);
    if (Number(res.status) !== 1) {
      if (isSessionExpired(res.status, res.message)) {
        throw new SessionExpiredError(res.message || '登录态失效');
      }
      throw new ApiError('保存资料失败：' + short(res), { step: 'setProfile' });
    }
    this.a.ctx.log.info('已补齐必填资料');
    return body;
  }

  async ensureProfile() {
    let profile = null;
    try {
      profile = await this.getProfile();
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      // 没有资料时按空资料处理，继续尝试保存。
      this.a.ctx.log.warn('读取资料失败，按未完善资料处理：' + error.message);
    }
    if (this.profileMissing(profile)) {
      await this.setProfile();
      profile = await this.getProfile();
    }
    if (this.profileMissing(profile)) {
      throw new ProfileIncompleteError('必填资料保存后仍未生效');
    }
    return profile;
  }

  async bindPhone(auth) {
    const res = await this.post(EP_BIND_PHONE, {
      invite_user_id: '',
      share_user_id: '',
      share_path: '',
      token: this.tmpToken,
      reg_id: this.regId,
      encryptedData: auth.encryptedData,
      iv: auth.iv,
      brand: 'microsoft',
      model: 'PC',
      system: 'Windows',
      s_id: '',
    });
    const data = res && res.data && typeof res.data === 'object' ? res.data : {};
    if ((Number(res.status) === 1 || Number(res.status) === 2) && data.s_id) {
      this.sId = String(data.s_id);
      this.isReg = Number(data.is_reg) === 1 || Number(res.status) === 2;
      return res;
    }
    if (isSessionExpired(res.status, res.message)) {
      throw new SessionExpiredError(res.message || '登录态失效');
    }
    throw new ApiError('绑定手机号失败：' + short(res), { step: 'bindPhone' });
  }

  async points() {
    try {
      const res = await this.post(EP_COIN, {});
      if (Number(res.status) === 1 && res.data) {
        const balance = numeric(res.data.coin);
        if (balance !== null) return balance;
      }
      this.a.ctx.log.warn('查询金币失败：' + short(res));
    } catch (error) {
      this.a.ctx.log.warn('查询金币失败：' + (error.message || error));
    }
    return null;
  }

  async sign() {
    const info = await this.userIndex();
    if (info.issign === true || Number(info.issign) === 1) {
      return { ok: true, alreadyDone: true, message: '今天已经签到过了' };
    }

    const res = await this.post(EP_SIGN, {});
    if (Number(res.status) === 1) {
      return { ok: true, alreadyDone: false, message: '签到成功' };
    }
    if (isAlreadySigned(res.message)) {
      return { ok: true, alreadyDone: true, message: '今天已经签到过了' };
    }
    if (isProfileIncomplete(res.status, res.message)) {
      throw new ProfileIncompleteError(res.message || '资料未完善');
    }
    if (isSessionExpired(res.status, res.message)) {
      throw new SessionExpiredError(res.message || '登录态失效');
    }
    return {
      ok: false,
      alreadyDone: false,
      message: '签到失败：' + (res.message || short(res)),
      details: { status: res.status, message: res.message || short(res) },
    };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new RrkTask(adapter);

    let before = null;
    let result;
    try {
      await task.login();
      before = await task.points();
      result = await task.sign();
    } catch (error) {
      if (error instanceof NotRegisteredError) {
        throw ctx.manualRequired(
          '微信账号还未注册红人通告，请先执行注册脚本：' + (error.message || ''),
          { details: { action: 'register' } },
        );
      }
      if (error instanceof ProfileIncompleteError) {
        throw ctx.manualRequired(
          '红人通告资料未完善，请先执行注册脚本补齐必填资料：' + (error.message || ''),
          { details: { action: 'register' } },
        );
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || ''));
      }
      throw error;
    }

    const after = await task.points();
    const balance = after === null ? before : after;
    const earned =
      before !== null && after !== null && after > before ? after - before : undefined;

    if (balance !== null) {
      await ctx.points.sync({
        balance,
        estimated: false,
        rulesText: '红人通告每日签到奖励金币，具体以小程序页面为准',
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
              earned,
            },
      details: result.details,
      data: {
        balance,
        coinBefore: before,
        coinAfter: after,
      },
    };
  },
  RrkTask,
  __test: { numeric, maskPhone, isAlreadySigned, isSessionExpired, isProfileIncomplete },
};
