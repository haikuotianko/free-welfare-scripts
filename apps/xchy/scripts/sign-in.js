'use strict';

/**
 * 携程会员（xchy）每日签到。
 *
 * 迁移自青龙脚本 xchy.js：
 *   - PASSPORT gateway 三步登录：
 *       1) POST /gateway/api/soa2/14553/wechatLogin.json        {AccountHead, Data:{authCode,thirdConfigCode,Context}}
 *       2) POST /gateway/api/soa2/14553/authenticate.json       {AccountHead, Data:{authCode,thirdType,thirdConfigCode,context}}
 *       3) POST /gateway/api/soa2/12559/thirdPartyLogin.json    {AccountHead, Data:{token,extendedProperties}}
 *     -> Result.ticket / duid / udl / uid / openId
 *   - m.ctrip.com Cookie 直连：
 *       POST /restapi/soa2/13012/getSignTodayInfoProxy  查询签到状态与 totalPoint
 *       POST /restapi/soa2/22769/signToday              {openId} 签到
 *   - 保留原脚本的 ACCESS_CODE / CLIENT_ID / PACKAGE_VERSION 固定应用常量、UA、Cookie 顺序。
 *   - 401/11001、404002「未满足当前活动参与条件」是携程运行态校验（风控），按失败返回。
 *   - 登录链走通但 thirdPartyLogin 没返回 ticket = 该微信号未在携程注册/绑定，抛 manualRequired。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx0e6ed4f51db9d078';
const PACKAGE_VERSION = '1055';
const CLIENT_ID = '09031101311473737701';
const ACCESS_CODE = 'XTHYY69RNSKLWEICHATMINI';
const API_BASE = 'https://m.ctrip.com';
const PASSPORT_BASE = 'https://passport.ctrip.com/gateway/api';
const CACHE_TTL_SECONDS = 7 * 86400;
const ACCEPTED_STATUS = [200, 201, 202, 204, 400, 401, 403, 404, 405, 409, 412, 422, 429, 500, 502, 503, 504];
const UA_MP =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI MiniProgramEnv/Windows WindowsWechat/WMPF';

/** 业务或网络错误。 */
class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

/** 登录链正常，但该微信号没有携程会员身份。 */
class NoAccountError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NoAccountError';
  }
}

/** 截断日志/错误里的响应体。 */
function short(value, max = 300) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? text.slice(0, max) + '...' : text;
}

/** 兼容 axios 已解析和字符串两种响应。 */
function parseJsonMaybe(value) {
  if (!value || typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch (error) {
    return value;
  }
}

/** 携程响应成功标记，兼容大写 ResponseStatus 和 H5 的 responseStatus。 */
function okResponseStatus(data) {
  if (!data) return false;
  return Boolean(
    (data.ResponseStatus && data.ResponseStatus.Ack === 'Success') ||
      (data.responseStatus && data.responseStatus.ack === 'Success'),
  );
}

/** 取数字，失败返回 null。 */
function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** 日志里只显示 uid/ticket 的首尾。 */
function mask(value) {
  const text = String(value || '');
  if (!text) return '';
  if (text.length <= 12) return text.slice(0, 3) + '***';
  return text.slice(0, 6) + '***' + text.slice(-6);
}

function isTokenError(text) {
  return /token|登录|未授权|失效|过期|未登录|鉴权/i.test(String(text || ''));
}

class XchyTask {
  constructor(adapter) {
    this.a = adapter;
    this.ticket = '';
    this.duid = '';
    this.udl = '';
    this.uid = '';
    this.ctripOpenId = '';
    this.lastTotalPoint = null;
  }

  gatewayHeaders() {
    return {
      'Content-Type': 'application/json',
      'User-Agent': UA_MP,
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PACKAGE_VERSION + '/page-frame.html',
    };
  }

  /** PASSPORT gateway：body 为 JSON 字符串，返回 { ReturnCode, Result }。 */
  async gateway(pathname, data) {
    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        url: PASSPORT_BASE + '/' + pathname,
        headers: this.gatewayHeaders(),
        rawBody: JSON.stringify(data),
        timeoutMs: 30000,
        acceptedStatus: ACCEPTED_STATUS,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    const body = parseJsonMaybe(response.data) || {};
    if (response.status !== 200 || Number(body.ReturnCode) !== 0) {
      throw new ApiError(
        pathname + ' 失败[' + response.status + ']：' + short(body),
        body.ReturnCode,
        response.status,
      );
    }
    return parseJsonMaybe(body.Result || '{}') || {};
  }

  h5Headers() {
    const cookies = [];
    if (this.ticket) cookies.push('cticket=' + this.ticket);
    if (this.duid) cookies.push('DUID=' + encodeURIComponent(this.duid));
    if (this.udl) cookies.push('_udl=' + this.udl);
    cookies.push('GUID=' + CLIENT_ID);
    return {
      'Content-Type': 'application/json',
      'User-Agent': UA_MP,
      Referer: 'https://m.ctrip.com/',
      Cookie: cookies.join('; ') + ';',
    };
  }

  /** m.ctrip.com H5 接口（cticket cookie 鉴权）。 */
  async h5Api(pathname, data) {
    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        url: API_BASE + pathname,
        headers: this.h5Headers(),
        body: data || {},
        timeoutMs: 30000,
        acceptedStatus: ACCEPTED_STATUS,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    const dataBody = parseJsonMaybe(response.data);
    const text =
      typeof dataBody === 'string' ? dataBody : response.text || JSON.stringify(dataBody || {});
    return { status: response.status, data: dataBody || {}, text };
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });

    const wxLogin = await this.gateway('soa2/14553/wechatLogin.json', {
      AccountHead: {},
      Data: { authCode: code, thirdConfigCode: ACCESS_CODE, Context: {} },
    });
    if (!wxLogin.wechatCode || Number((wxLogin.resultStatus || {}).returnCode) !== 0) {
      throw new ApiError('wechatLogin 未返回 wechatCode：' + short(wxLogin), 14553);
    }

    const auth = await this.gateway('soa2/14553/authenticate.json', {
      AccountHead: {},
      Data: {
        authCode: wxLogin.wechatCode,
        thirdType: 'wechat_app',
        thirdConfigCode: ACCESS_CODE,
        context: { encryptedData: '', iv: '', uuid: '' },
      },
    });
    if (!auth.token || Number((auth.resultStatus || {}).returnCode) !== 0) {
      throw new ApiError('authenticate 未返回 token', 14553);
    }

    const login = await this.gateway('soa2/12559/thirdPartyLogin.json', {
      AccountHead: {},
      Data: {
        accountHead: { locale: 'zh_CN', platform: 'MINIAPP' },
        token: auth.token,
        extendedProperties: {
          clientID: CLIENT_ID,
          page_id: '',
          Url: '',
          thirdConfigCode: ACCESS_CODE,
          deviceName: 'Windows PC',
          OsType: 'windows',
        },
      },
    });
    if (!login.ticket || Number((login.resultStatus || {}).returnCode) !== 0) {
      throw new NoAccountError('thirdPartyLogin 未返回 ticket：' + short(login));
    }

    this.ticket = String(login.ticket);
    this.duid = String(login.duid || (login.extendedProperties && login.extendedProperties.duid) || '');
    this.udl = String(login.udl || '');
    this.uid = String(login.uid || (login.extendedProperties && login.extendedProperties.uid) || '');
    this.ctripOpenId = String(
      login.openId || (login.extendedProperties && login.extendedProperties.openId) || '',
    );

    await this.saveCache();
    this.a.ctx.log.info('登录成功：' + mask(this.uid || this.ticket));
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (!cached || !cached.ticket) return false;
    this.ticket = String(cached.ticket);
    this.duid = String(cached.duid || '');
    this.udl = String(cached.udl || '');
    this.uid = String(cached.uid || '');
    this.ctripOpenId = String(cached.ctripOpenId || '');
    return true;
  }

  async saveCache() {
    await this.a.cacheSet(
      'auth',
      {
        ticket: this.ticket,
        duid: this.duid,
        udl: this.udl,
        uid: this.uid,
        ctripOpenId: this.ctripOpenId,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.ticket = '';
    this.duid = '';
    this.udl = '';
    this.uid = '';
    this.ctripOpenId = '';
    await this.a.cacheDelete('auth');
  }

  async querySignStatus() {
    // getSignTodayInfoProxy 走 Cookie 直连通道可读；代理通道会被运行态校验 401/11001 拦截。
    const res = await this.h5Api('/restapi/soa2/13012/getSignTodayInfoProxy', {});
    const data = res.data || {};
    if (res.status !== 200 || !okResponseStatus(data)) {
      this.a.ctx.log.warn(
        '签到状态查询异常[' + res.status + ']：' + short(res.text, 300),
      );
      return null;
    }

    const info = parseJsonMaybe(data.responseJson || '{}') || {};
    const signed = info.sign === true;
    this.lastTotalPoint = numeric(info.totalPoint);
    this.a.ctx.log.info(
      '今日签到状态：' + (signed ? '已签到' : '未签到') +
        (this.lastTotalPoint === null ? '' : '，积分 ' + this.lastTotalPoint),
    );
    return { signed, totalPoint: this.lastTotalPoint, raw: info };
  }

  async sign(retry = true) {
    const status = await this.querySignStatus();
    if (status && status.signed) {
      return { ok: true, alreadyDone: true, message: '今日已签到', gained: 0 };
    }

    const openId = this.ctripOpenId || this.a.account.ref || '';
    const res = await this.h5Api('/restapi/soa2/22769/signToday', { openId });
    const data = res.data || {};
    const code = numeric(data.code);
    const message = String(data.message || data.Message || '');
    const gained =
      (numeric(data.baseIntegratedPoint) || 0) + (numeric(data.extraIntegratedPoint) || 0);

    if (res.status === 401 && (String(data.code) === '11001' || code === 11001)) {
      return {
        ok: false,
        message:
          '签到被携程运行态校验拦截(401/11001)：' +
          (message || '写接口需要小程序运行态私有签名'),
        blocked: true,
        gained: 0,
        data: { status: res.status, code: data.code, message },
      };
    }

    if (res.status !== 200) {
      if (retry && (res.status === 403 || isTokenError(res.text))) {
        this.a.ctx.log.info('会话可能失效，重新登录后重试');
        await this.clearCache();
        await this.login();
        return this.sign(false);
      }
      return {
        ok: false,
        message: '签到请求异常[' + res.status + ']：' + short(res.text, 300),
        gained: 0,
        data: { status: res.status, code: data.code, message },
      };
    }

    if (okResponseStatus(data) && (code === 0 || /成功/.test(message))) {
      return {
        ok: true,
        alreadyDone: false,
        message: '签到成功' + (message ? '：' + message : '') + (gained ? '，积分+' + gained : ''),
        gained,
        data: { status: res.status, code: data.code, message, gained },
      };
    }

    if (/已签到|已经签到|无法补签|重复/.test(message) || code === 400001) {
      return {
        ok: true,
        alreadyDone: true,
        message: '今日已签到（' + (message || code) + '）',
        gained: 0,
        data: { status: res.status, code: data.code, message },
      };
    }

    // 404002「未满足当前活动参与条件」= 携程运行态校验（风控），Cookie 直连拿不到私有签名。
    if (code === 404002 || /未满足当前活动参与条件/.test(message)) {
      return {
        ok: false,
        message:
          '签到被携程运行态校验（风控）拦截：' +
          (message || code) +
          '（登录/状态查询正常，写操作需运行态私有签名）',
        blocked: true,
        gained: 0,
        data: { status: res.status, code: data.code, message },
      };
    }

    if (retry && isTokenError(res.text)) {
      this.a.ctx.log.info('会话可能失效，重新登录后重试');
      await this.clearCache();
      await this.login();
      return this.sign(false);
    }

    return {
      ok: false,
      message: '签到失败：' + short(res.text, 300),
      gained: 0,
      data: { status: res.status, code: data.code, message },
    };
  }

  async run() {
    if (await this.loadCache()) {
      this.a.ctx.log.info('使用缓存 ticket');
    } else {
      await this.login();
    }

    const result = await this.sign();

    let points = this.lastTotalPoint;
    let pointsEstimated = false;
    if (result.ok) {
      try {
        const latest = await this.querySignStatus();
        if (latest && latest.totalPoint !== null) {
          points = latest.totalPoint;
        } else if (points !== null && result.gained) {
          points += result.gained;
          pointsEstimated = true;
        }
      } catch (error) {
        this.a.ctx.log.warn('签到后查询积分失败：' + (error.message || error));
        if (points !== null && result.gained) {
          points += result.gained;
          pointsEstimated = true;
        }
      }
    }

    return { ...result, points, pointsEstimated };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new XchyTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof NoAccountError) {
        throw ctx.manualRequired('该微信号还未在携程注册/绑定会员，请先在小程序内登录一次', {
          details: { action: 'register' },
        });
      }
      throw error;
    }

    const points = numeric(result.points);
    if (points !== null) {
      await ctx.points.sync({
        balance: points,
        estimated: Boolean(result.pointsEstimated),
        rulesText: '携程会员每日签到积分，具体以携程小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: points === null ? undefined : { pointsAfter: points },
      data: result.data,
    };
  },
  XchyTask,
  __test: { okResponseStatus, numeric, parseJsonMaybe },
};
