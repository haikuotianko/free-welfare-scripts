'use strict';

/**
 * 全棉时代小程序每日签到。
 *
 * 迁移自青龙脚本 wxapp/qmsd.js（主）与 wxapp/quanmianshidai.py（同 AppID 的旧版实现，
 * 仅有签到接口 /api/member/signIn/point 不同，未采用）。保持原接口与请求头：
 *   - GET  /api/wx/main/login?code=<wx code>       登录，返回 token + member（member.availablePoint 为积分）
 *   - POST /api/new/navigation/category/query      首页组件里解析签到 ID（QD\d+）
 *   - GET  /api/new/navigation/nav/query           顶部导航兜底解析签到 ID
 *   - GET  /api/new/member/sign/index?signId=      签到详情（signMember.signDateList / signDays）
 *   - POST /api/new/member/sign/signIn             签到（数组非空 = 成功，[0].rewardPoint；空数组 = 今日已签）
 *
 * 请求头：tag=v3.0 / token=<登录 token> / code=<设备 UUID> / referer=servicewechat
 *   code 为客户端设备标识，按账号缓存在 ctx.cache，不是个人凭据。
 * 业务成功码：接口返回 code=200；签到接口直接返回数组。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxdfcaa44b1aa891a7';
const PAGE_VERSION = '1376';
const API_HOST = 'https://nmp.pureh2b.com';
const DEFAULT_SIGN_ID = 'QD26060001';
const CATEGORY_ID = '010002';
const DEVICE_CACHE_KEY = 'device';
const DEVICE_CACHE_TTL_SECONDS = 365 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_4 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.34(0x18002230) NetType/WIFI Language/zh_CN';

const EP_LOGIN = '/api/wx/main/login';
const EP_CATEGORY = '/api/new/navigation/category/query';
const EP_NAV = '/api/new/navigation/nav/query';
const EP_SIGN_INDEX = '/api/new/member/sign/index';
const EP_SIGN_IN = '/api/new/member/sign/signIn';

/** 业务或网络错误。 */
class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

/** 账号未注册/未绑定全棉时代会员。 */
class RegistrationError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RegistrationError';
    this.details = details || { action: 'register' };
  }
}

/** 取数字，失败返回 null。 */
function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** 北京时间今天（YYYY-MM-DD），与小程序签到日期口径一致。 */
function chinaToday() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

/** 响应截断，便于日志。 */
function short(value, limit = 300) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (!text) return '';
  return text.length > limit ? text.slice(0, limit) + '...' : text;
}

/** 从 redirectInfo.info 里解析签到 ID（原脚本 parseSignIdFromInfo）。 */
function parseSignIdFromInfo(info) {
  if (!info || typeof info !== 'string') return [];
  const ids = [];
  const queries = info.match(/[?&]id=[^&\s"']+/gi) || [];
  for (const item of queries) ids.push(decodeURIComponent(item.replace(/^[?&]id=/i, '')));
  const plain = info.match(/QD\d+/gi) || [];
  for (const item of plain) ids.push(item);
  return ids;
}

/** 递归收集组件树里的候选 ID（原脚本 findSignIdInObject 的泛化）。 */
function collectSignIds(value, out) {
  const list = out || [];
  if (!value) return list;
  if (typeof value === 'string') {
    for (const id of parseSignIdFromInfo(value)) list.push(id);
    return list;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectSignIds(item, list);
    return list;
  }
  if (typeof value === 'object') {
    for (const key of Object.keys(value)) collectSignIds(value[key], list);
  }
  return list;
}

/**
 * 选择签到 ID：原脚本取第一个 id= 或 QD\d+；这里优先取 QD 形态，
 * 避免首页其它组件（如红包 id=HBY000135）被误当成签到 ID。
 */
function findSignId(value) {
  const ids = collectSignIds(value, []);
  return ids.find((id) => /^QD\d+$/i.test(String(id))) || '';
}

class QmsdTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.deviceCode = '';
    this.signId = String(adapter.ctx.env.get('QMSD_SIGN_ID', DEFAULT_SIGN_ID) || DEFAULT_SIGN_ID);
    this.member = null;
    this.availablePoint = null;
  }

  headers(extra = {}) {
    const headers = {
      tag: 'v3.0',
      token: this.token || '',
      code: this.deviceCode,
      'content-type': 'application/json;charset=UTF-8',
      accept: '*/*',
      'user-agent': USER_AGENT,
      referer: `https://servicewechat.com/${MINI_APP_ID}/${PAGE_VERSION}/page-frame.html`,
      ...extra,
    };
    return headers;
  }

  async request(method, apiPath, options = {}) {
    let response;
    try {
      response = await this.a.request({
        method,
        url: API_HOST + apiPath,
        headers: this.headers(),
        query: options.params,
        body: options.data,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError(`${apiPath} 请求失败：${error.message || error}`, error.code, error.status);
    }
    const data = response.data;
    // 原脚本允许 500 的 JSON 响应进入业务判断，仅在海报/HTML 报错时抛错
    if (response.status !== 200 && (!data || typeof data !== 'object')) {
      throw new ApiError(`${apiPath} HTTP ${response.status}: ${short(data)}`, undefined, response.status);
    }
    return data;
  }

  async ensureDevice() {
    const cached = await this.a.cacheGet(DEVICE_CACHE_KEY, '');
    this.deviceCode = String(cached || '') || this.a.ctx.crypto.uuid();
    if (!cached) await this.a.cacheSet(DEVICE_CACHE_KEY, this.deviceCode, DEVICE_CACHE_TTL_SECONDS);
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const res = await this.request('GET', EP_LOGIN, { params: { code } });
    // 兼容两种包裹：{data:{token,member}} 与 {token,member}（qmsd.js / quanmianshidai.py 各按一种写）
    const payload =
      res && typeof res === 'object' && res.data && typeof res.data === 'object' ? res.data : res || {};
    const token = String(payload.token || (res && res.token) || '');
    const member = payload.member !== undefined ? payload.member : res && res.member;
    const bind = payload.bind !== undefined ? payload.bind : res && res.bind;
    const message = String((res && (res.message || res.msg)) || short(res));

    if (token && member) {
      this.token = token;
      this.member = member;
      this.availablePoint = numeric(member.availablePoint);
      this.a.ctx.log.info(
        '登录成功，积分：' + (this.availablePoint === null ? '?' : this.availablePoint),
      );
      return;
    }

    // bind="no" / member=null（有 openid 但无会员）= 该微信号未注册/未绑定会员
    const hasOpenid = Boolean((res && res.openid) || token);
    const memberMissing = member === null || member === undefined;
    if (
      (memberMissing && (bind === 'no' || hasOpenid)) ||
      /未注册|注册|未绑定|绑定|会员/i.test(message)
    ) {
      throw new RegistrationError(
        `该微信号还没有在全棉时代注册/绑定会员：${bind === 'no' ? 'bind=no(未绑定会员)' : message}`,
        { action: 'register', bind },
      );
    }
    throw new ApiError('登录未返回 token：' + message, res && res.code, 500);
  }

  async fetchSignId() {
    try {
      const cat = await this.request('POST', EP_CATEGORY, {
        data: { pageNum: 1, pageSize: 10, venueType: 'MAIN', categoryId: CATEGORY_ID },
      });
      if (cat && Number(cat.code) === 200 && cat.data) {
        const signId = findSignId(cat.data.componentList);
        if (signId) {
          this.signId = signId;
          this.a.ctx.log.info('自动获取签到 ID：' + signId + '（首页组件）');
          return;
        }
        let navId = '';
        try {
          navId = (JSON.parse(cat.data.pageConfig || '{}') || {}).topNavigationId || '';
        } catch (error) {
          navId = '';
        }
        if (navId) {
          const nav = await this.request('GET', EP_NAV, { params: { navigationId: navId } });
          if (nav && Number(nav.code) === 200) {
            const navSignId = findSignId(nav.data);
            if (navSignId) {
              this.signId = navSignId;
              this.a.ctx.log.info('自动获取签到 ID：' + navSignId + '（顶部导航）');
              return;
            }
          }
        }
      }
    } catch (error) {
      this.a.ctx.log.warn('自动获取签到 ID 异常：' + (error.message || error));
    }
    this.a.ctx.log.warn('自动获取签到 ID 失败，使用默认：' + this.signId);
  }

  /** 返回 true = 今日已签。 */
  async signStatus() {
    try {
      const res = await this.request('GET', EP_SIGN_INDEX, { params: { signId: this.signId } });
      const base = (res && res.baseInfoVo) || {};
      if (base.activityStatus === 'FINISHED') {
        this.a.ctx.log.warn('签到活动已结束：' + (base.name || this.signId) + '，请检查签到 ID');
      }
      if (res && res.signMember) {
        const days = numeric(res.signMember.signDays) || 0;
        const list = Array.isArray(res.signMember.signDateList) ? res.signMember.signDateList : [];
        this.a.ctx.log.info('签到详情：累计' + days + '天');
        return list.includes(chinaToday());
      }
      this.a.ctx.log.warn('签到详情为空：' + short(res));
    } catch (error) {
      this.a.ctx.log.warn('签到详情异常：' + (error.message || error));
    }
    return false;
  }

  async doSign() {
    const res = await this.request('POST', EP_SIGN_IN, {
      data: { signType: 1, signInId: this.signId },
    });
    if (Array.isArray(res)) {
      if (res.length > 0) {
        const point = numeric(res[0] && res[0].rewardPoint) || 0;
        return {
          alreadyDone: false,
          gained: point,
          message: '签到成功' + (point ? '，获得 ' + point + ' 积分' : ''),
        };
      }
      return { alreadyDone: true, gained: 0, message: '今日已签到' };
    }
    const message = String((res && (res.message || res.msg)) || short(res));
    if (/已签|签到过|重复|已完成/.test(message)) {
      return { alreadyDone: true, gained: 0, message: '今日已签到（' + message + '）' };
    }
    throw new ApiError('签到失败：' + message, res && res.code);
  }

  async run() {
    await this.ensureDevice();
    await this.login();
    await this.fetchSignId();

    if (await this.signStatus()) {
      return {
        ok: true,
        alreadyDone: true,
        message: '今日已签到',
        gained: 0,
        balance: this.availablePoint,
      };
    }

    const sign = await this.doSign();
    // 登录返回的 availablePoint 是本次运行开始时的余额；签到成功的 rewardPoint 由服务端确认发放
    const balance =
      this.availablePoint === null ? null : this.availablePoint + (sign.gained || 0);
    return {
      ok: true,
      alreadyDone: sign.alreadyDone,
      message: sign.message,
      gained: sign.gained,
      balance,
    };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new QmsdTask(adapter);
    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegistrationError) {
        throw ctx.manualRequired(error.message, { details: error.details || { action: 'register' } });
      }
      throw error;
    }

    const balance = typeof result.balance === 'number' ? result.balance : null;
    if (balance !== null) {
      await ctx.points.sync({
        balance,
        estimated: false,
        rulesText: '全棉时代每日签到得积分，具体以小程序签到页规则为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: balance === null ? undefined : { pointsAfter: balance },
      data: { balance, gained: result.gained, signId: task.signId },
    };
  },
  QmsdTask,
  __test: { numeric, chinaToday, short, parseSignIdFromInfo, collectSignIds, findSignId },
};
