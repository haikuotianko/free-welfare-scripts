'use strict';

/**
 * 腾讯地图小程序每日签到。
 *
 * 迁移自青龙脚本 wxapp/txdt.js，接口、请求头与签名保持不变：
 *   1. ctx.yyb.getCode 取 code
 *   2. POST https://miniapp.map.qq.com/minLogin/v2/login
 *          -> { user_id, openid, session_id, ... }，err_code==0 成功
 *   3. POST https://miniapp.map.qq.com/minLogin/v2/getUserInfo
 *   4. POST https://mmapgwh.map.qq.com/activity/v1/withdraw/home   现金/金币
 *   5. POST https://mmapgwh.map.qq.com/activity/v1/assert/home     资产
 *   6. POST https://mmapgwh.map.qq.com/activity/v1/checkin/calendar 签到状态
 *   7. POST https://mmapgwh.map.qq.com/activity/v1/checkin         签到
 *
 * 登录签名 mapservice-*：参数按 key 升序拼 k=v&...，末尾追加 secretKey，sha256。
 * 地图签名 tmap-default-sign：md5(`mapinst=0&mapnonce=0&reqid=&reqtime=` + path + `0` + secret)。
 * 签到头 sign：sha256(`request_id=&from_source=&timestamp=&token=`).toUpperCase()。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const APP = { name: '腾讯地图', appid: 'wx7643d5f831302ab0', version: 545 };
const MINI_LOGIN_BASE = 'https://miniapp.map.qq.com';
const MAP_BASE = 'https://mmapgwh.map.qq.com';
const LOGIN_ACCESS_KEY = '1';
const LOGIN_SECRET_KEY = '4300eec60bedec22a73408a0d76b03ec';
const TMAP_SECRET = '3a9875e795c3ecff15f617085e72d4cc';
const CHECKIN_TOKEN = 'e643d512f085d621bf6c9e80310d0498';
const ACTIVITY_ID = 1721983577;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'MicroMessenger/3.9.12 MiniProgramEnv/Windows WindowsWechat/WMPF';

/** 业务或网络错误。 */
class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

function short(value, max = 320) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

function objectOrJson(data, text) {
  if (data && typeof data === 'object') return data;
  if (typeof data === 'string') {
    try {
      return JSON.parse(data);
    } catch (error) {
      return {};
    }
  }
  if (text) {
    try {
      return JSON.parse(text);
    } catch (error) {
      return {};
    }
  }
  return {};
}

/** 保留原脚本的排序规则：key 升序，跳过 undefined / null。 */
function sortedQuery(data) {
  const normalized = {};
  Object.keys(data)
    .sort()
    .forEach((key) => {
      if (data[key] !== undefined && data[key] !== null) normalized[key] = data[key];
    });
  return Object.keys(normalized)
    .map((key) => `${key}=${normalized[key]}`)
    .join('&');
}

function formatCoin(value) {
  const num = Number(value || 0);
  return `${num}(${(num / 100).toFixed(2)})`;
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** 登录接口 mapservice-* 签名。 */
function loginSign(crypto, { appId, sessionId = '-1', openId, userId, postBody }) {
  const reqId = crypto.md5(`${Math.random()} ${Date.now()}`);
  const reqTime = Date.now().toString().slice(0, 10);
  const signParams = {
    appId,
    reqId,
    reqTime,
    userId,
    openID: openId,
    sessionID: sessionId,
    accessKey: LOGIN_ACCESS_KEY,
    businessStr: JSON.stringify(postBody),
  };
  const signText = `${sortedQuery(signParams)}&secretKey=${LOGIN_SECRET_KEY}`;
  const headers = {
    'mapservice-sign-version': 'v2',
    'mapservice-sign': crypto.sha256(signText),
    'mapservice-reqid': reqId,
    'mapservice-reqtime': reqTime,
    'mapservice-appid': appId,
    'mapservice-accesskey': LOGIN_ACCESS_KEY,
    'mapservice-sessionid': sessionId,
  };
  if (sessionId && sessionId !== '-1') {
    headers['mapservice-openid'] = openId;
    headers['mapservice-userid'] = userId;
  }
  return headers;
}

/** 地图 H5 接口 tmap-* 签名。 */
function mapH5Sign(crypto, apiPath, user) {
  const reqId = crypto.uuid();
  const reqTime = Date.now();
  const normalizedPath = apiPath.split('?')[0];
  const signBase = `mapinst=0&mapnonce=0&reqid=${reqId}&reqtime=${reqTime}`;
  const defaultSign = crypto.md5(`${signBase}${normalizedPath}0${TMAP_SECRET}`);
  const headers = {
    'tmap-reqid': reqId,
    'tmap-reqtime': String(reqTime),
    'tmap-userid': String(Number(user.user_id) || Number(user.userId) || 0),
    'tmap-login-ssid': String(user.session_id || user.sessionId || 0),
    'tmap-imei': '0',
    'tmap-qimei': '0',
    'tmap-qimei36': '0',
    'tmap-nonce': '0',
    'tmap-install-id': '0',
    'tmap-sign': '0',
    'tmap-default-sign': defaultSign,
    'tmap-app-version': '0',
    'tmap-channel': '0',
    'tmap-engine': 'web',
    'tmap-mini-login-ssid': String(user.map_session_id || user.mapSessionId || ''),
    'tmap-app-id': user.appId || APP.appid,
  };
  if (user.openid || user.openId) headers['tmap-openid'] = user.openid || user.openId;
  return headers;
}

/** 签到接口请求头签名。 */
function checkinHeader(crypto, user) {
  const requestId = crypto.uuid();
  const timestamp = Math.floor(Date.now() / 1000);
  const signText = `request_id=${requestId}&from_source=${APP.appid}&timestamp=${timestamp}&token=${CHECKIN_TOKEN}`;
  return {
    user_id: user.openid || user.openId,
    from_source: APP.appid,
    request_id: requestId,
    timestamp: String(timestamp),
    sign: crypto.sha256(signText).toUpperCase(),
  };
}

class TencentMapTask {
  constructor(adapter) {
    this.a = adapter;
    this.loginInfo = {};
    this.userInfo = {};
  }

  async request(options) {
    try {
      return await this.a.request({
        method: options.method || 'POST',
        url: options.url,
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'application/json, text/plain, */*',
          Referer: `https://servicewechat.com/${APP.appid}/${APP.version}/page-frame.html`,
          ...(options.headers || {}),
        },
        body: options.body,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }
  }

  async miniLogin() {
    const code = await this.a.getCode({ appId: APP.appid });
    if (!code) throw new ApiError('YYB 未返回 code');
    const body = {
      seqid: this.a.ctx.crypto.uuid(),
      app_id: APP.appid,
      auth_code: code,
      devHeader: {},
    };
    const response = await this.request({
      url: `${MINI_LOGIN_BASE}/minLogin/v2/login`,
      headers: {
        'content-type': 'application/json',
        ...loginSign(this.a.ctx.crypto, { appId: APP.appid, postBody: body }),
      },
      body,
    });
    const data = objectOrJson(response.data, response.text);
    if (response.status !== 200 || Number(data.err_code) !== 0) {
      throw new ApiError(
        `登录失败 HTTP ${response.status}：${short(data)}`,
        data.err_code,
        response.status,
      );
    }
    this.loginInfo = { ...data, appId: APP.appid };
    this.a.ctx.log.info('登录成功：userId=' + (data.user_id || '未知'));
  }

  async queryUser() {
    const user = this.loginInfo;
    if (!user.user_id && !user.openid) {
      this.a.ctx.log.warn('用户信息：登录响应缺少 userId/openid');
      return false;
    }
    const body = {
      seqid: this.a.ctx.crypto.uuid(),
      app_id: APP.appid,
      userId: user.user_id,
      openId: user.openid,
      source: 'mini-tencentmap',
    };
    const response = await this.request({
      url: `${MINI_LOGIN_BASE}/minLogin/v2/getUserInfo`,
      headers: {
        'content-type': 'application/json',
        ...loginSign(this.a.ctx.crypto, {
          appId: APP.appid,
          sessionId: user.session_id,
          userId: user.user_id,
          openId: user.openid,
          postBody: body,
        }),
      },
      body,
    });
    const data = objectOrJson(response.data, response.text);
    if (response.status !== 200 || Number(data.err_code) !== 0) {
      this.a.ctx.log.warn(`用户信息：查询失败 HTTP ${response.status}：${short(data)}`);
      return false;
    }
    this.userInfo = data || {};
    this.a.ctx.log.info(
      `用户信息：${data.nickname || '微信用户'}，userId=${data.userid || user.user_id}`,
    );
    return true;
  }

  async mapApi(apiPath, body) {
    const response = await this.request({
      url: `${MAP_BASE}${apiPath}`,
      headers: {
        'content-type': 'application/json',
        ...checkinHeader(this.a.ctx.crypto, this.loginInfo),
        ...mapH5Sign(this.a.ctx.crypto, apiPath, this.loginInfo),
      },
      body,
    });
    const data = objectOrJson(response.data, response.text);
    if (response.status !== 200 || Number(data.code) !== 0) {
      throw new ApiError(
        `${apiPath} HTTP ${response.status}：${short(data)}`,
        data.code,
        response.status,
      );
    }
    return data.data || {};
  }

  async queryBalance(prefix = '现金余额') {
    const data = await this.mapApi('/activity/v1/withdraw/home', {
      activity_id: ACTIVITY_ID,
      game_id: 4,
      rule_id: 'tencent_map_withdraw',
    });
    this.a.ctx.log.info(
      `${prefix}：金币=${formatCoin(data.coins)}，可提现=${formatCoin(data.withdrawable_amount)}，` +
        `门槛=${formatCoin(data.current_withdraw_threshold)}，奖池=${formatCoin(data.jackpot_amount)}`,
    );
    return data;
  }

  async queryAssets() {
    const data = await this.mapApi('/activity/v1/assert/home', {
      activity_id: ACTIVITY_ID,
    });
    this.a.ctx.log.info(
      `资产信息：金币=${formatCoin(data.coins)}，优惠券=${data.coupons_total || 0}，` +
        `抽奖券=${data.lottery_ticket_total || 0}`,
    );
    return data;
  }

  todayKey() {
    const now = this.a.ctx.time.now();
    const year = now.getFullYear();
    const month = `${now.getMonth() + 1}`.padStart(2, '0');
    const day = `${now.getDate()}`.padStart(2, '0');
    return `${year}${month}${day}`;
  }

  async queryCalendar(prefix = '签到状态') {
    const data = await this.mapApi('/activity/v1/checkin/calendar', {
      activity_id: ACTIVITY_ID,
      game_id: 1,
      rule_id: 'tencent_map_checkin',
    });
    const today = (data.calendar && data.calendar[this.todayKey()]) || {};
    const prizes = Array.isArray(today.prizes)
      ? today.prizes
          .map((item) => `${item.name || item.type || '奖励'}:${item.amount === undefined ? '' : item.amount}`)
          .join('，')
      : '';
    this.a.ctx.log.info(
      `${prefix}：今日${today.checkin ? '已签' : '未签'}，周期已签=${data.checkin_days || 0}/` +
        `${data.period || 0}${prizes ? `，奖励=${prizes}` : ''}`,
    );
    return { data, today };
  }

  async checkin() {
    const { today } = await this.queryCalendar('签到前');
    if (today.checkin) {
      this.a.ctx.log.info('签到：今日已签到');
      return { ok: true, alreadyDone: true, message: '今日已签到' };
    }
    const data = await this.mapApi('/activity/v1/checkin', {
      activity_id: ACTIVITY_ID,
      game_id: 1,
      rule_id: 'tencent_map_checkin',
      nick: this.userInfo.nickname || '微信用户',
    });
    const prizes = Array.isArray(data.prizes)
      ? data.prizes
          .map((item) => `${item.name || item.type || '奖励'}:${item.amount === undefined ? '' : item.amount}`)
          .join('，')
      : short(data);
    this.a.ctx.log.info(`签到：成功${prizes ? `，${prizes}` : ''}`);
    return {
      ok: true,
      alreadyDone: false,
      message: `签到成功${prizes ? `：${prizes}` : ''}`,
      data: { prizes: data.prizes || [] },
    };
  }

  async run() {
    await this.miniLogin();
    await this.queryUser();
    const before = await this.queryBalance('签到前现金余额');
    await this.queryAssets();

    let result;
    try {
      result = await this.checkin();
    } catch (error) {
      this.a.ctx.log.warn('签到失败：' + (error.message || error));
      result = {
        ok: false,
        alreadyDone: false,
        message: '签到失败：' + (error.message || error),
      };
    }

    let after = null;
    try {
      after = await this.queryBalance('签到后现金余额');
    } catch (error) {
      this.a.ctx.log.warn('签到后余额查询失败：' + (error.message || error));
    }
    let calendar = null;
    try {
      calendar = await this.queryCalendar('签到后');
    } catch (error) {
      this.a.ctx.log.warn('签到后状态查询失败：' + (error.message || error));
    }

    const source = after || before || {};
    const balance = numeric(source.coins);
    const beforeCoins = numeric(before && before.coins);
    const earned =
      balance !== null && beforeCoins !== null ? Math.max(0, balance - beforeCoins) : null;

    return {
      ...result,
      points: balance,
      earned,
      data: {
        balance,
        withdrawable: source.withdrawable_amount === undefined ? null : source.withdrawable_amount,
        threshold:
          source.current_withdraw_threshold === undefined
            ? null
            : source.current_withdraw_threshold,
        checkinDays: calendar && calendar.data ? calendar.data.checkin_days : null,
        period: calendar && calendar.data ? calendar.data.period : null,
        nickname: this.userInfo.nickname || null,
      },
    };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new TencentMapTask(adapter);
    const result = await task.run();

    const balance = typeof result.points === 'number' ? result.points : null;
    if (balance !== null) {
      await ctx.points.sync({
        balance,
        estimated: false,
        rulesText: '腾讯地图签到金币，100 金币=1 元，具体以活动页面为准',
      });
    }

    const metrics = {};
    if (balance !== null) metrics.pointsAfter = balance;
    if (typeof result.earned === 'number') metrics.earned = result.earned;

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: Object.keys(metrics).length ? metrics : undefined,
      data: result.data,
    };
  },
  TencentMapTask,
  __test: { loginSign, mapH5Sign, checkinHeader, sortedQuery, numeric, formatCoin },
};
