'use strict';

/**
 * 小米社区小程序签到。
 *
 * 迁移自青龙脚本 xmsq.js：
 *   - POST account.xiaomi.com/pass/sns/wxapp/v2/code 用 wx code 换 wxSToken
 *   - Cookie 依次写入 deviceId / wxSToken / passToken / userId / cUserId
 *   - POST tokenLogin（不跟随重定向）建立小米账号会话
 *   - GET serviceLogin -> location（STS 地址）-> GET STS -> wx_vip_ph
 *   - GET  /mtop/planet/wechat/checkin/mypagedata 判断今日是否已签
 *   - POST /mtop/planet/wechat/member/addCommunityGrowUpPointByActionV2 签到
 *
 * 平台差异：青龙脚本通过 wx_server /wx/getuserinfo 取微信资料密文并写入
 * userInfo cookie；平台改用 YYB 的 operateWxData（webapi_getuserinfo）取同一份
 * 密文，再写入 userInfo cookie。缺少 userInfo cookie 时 tokenLogin 会返回 302，
 * 脚本会回退到 ctx.cache 里的首登票据；没有票据则抛 ctx.manualRequired。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx240a4a764023c444';
const PAGE_VERSION = '73';
const ACCOUNT_HOST = 'https://account.xiaomi.com';
const API_BASE = 'https://api.vip.miui.com';
const SID = 'wx_vip';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.73(0x18004939) NetType/WIFI Language/zh_CN';
const REFERER = `https://servicewechat.com/${MINI_APP_ID}/${PAGE_VERSION}/page-frame.html`;

/** 业务或网络错误。 */
class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

/** 该微信号还没有注册小米账号/社区。 */
class NoAccountError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NoAccountError';
  }
}

/** 小米账号未激活（未设置密码）。 */
class NotActivatedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NotActivatedError';
  }
}

/** 已有登录态，但缺少首登票据，需要真机登录一次。 */
class FirstLoginRequiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FirstLoginRequiredError';
  }
}

/** 登录态失效。 */
class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

function short(value, max = 300) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

/** 小米部分 JSON 接口以 &&&START&&& 开头。 */
function parseXiaomiJson(text) {
  if (text === undefined || text === null) return {};
  if (typeof text === 'object') return text;
  let value = String(text);
  if (value.startsWith('&&&START&&&')) value = value.slice('&&&START&&&'.length);
  else if (value.startsWith('&{')) value = value.slice(1);
  try {
    return JSON.parse(value);
  } catch (error) {
    return { __raw: value };
  }
}

/** 从响应里取正文，兼容 responseType=text / json。 */
function responseText(response) {
  if (!response) return '';
  if (typeof response.text === 'string') return response.text;
  if (typeof response.data === 'string') return response.data;
  if (response.data && typeof response.data === 'object') return JSON.stringify(response.data);
  return '';
}

function headerValue(headers, name) {
  if (!headers) return '';
  const target = String(name).toLowerCase();
  for (const key of Object.keys(headers)) {
    if (String(key).toLowerCase() === target) return headers[key];
  }
  return '';
}

/** 青龙脚本里的 CookieJar，平台 HTTP 客户端不自动保存 Cookie。 */
class CookieJar {
  constructor() {
    this.map = {};
  }

  setFromResponse(response) {
    const headers = response && response.headers;
    const direct = response && Array.isArray(response.setCookies) ? response.setCookies : [];
    const raw = direct.length > 0 ? direct : headerValue(headers, 'set-cookie');
    if (!raw) return;
    const values = Array.isArray(raw) ? raw : [String(raw)];
    for (const value of values) {
      // Node fetch 可能把多条 Set-Cookie 合并成一行，按 ", name=" 拆开。
      for (const line of String(value).split(/,(?=\s*[^;,]+=)/)) {
        const segment = line.split(';')[0];
        const eq = segment.indexOf('=');
        if (eq < 0) continue;
        const name = segment.slice(0, eq).trim();
        const val = segment.slice(eq + 1).trim();
        if (name) this.map[name] = val;
      }
    }
  }

  set(name, value) {
    this.map[name] = String(value);
  }

  get(name) {
    return this.map[name];
  }

  header() {
    return Object.entries(this.map)
      .map(([name, value]) => `${name}=${value}`)
      .join('; ');
  }
}

class XmsqTask {
  constructor(adapter) {
    this.a = adapter;
    this.jar = new CookieJar();
    this.ph = '';
  }

  async request(method, url, options = {}, followRedirects = true) {
    const headers = {
      'User-Agent': USER_AGENT,
      Referer: REFERER,
      Origin: 'https://servicewechat.com',
      Accept: '*/*',
    };
    const cookie = this.jar.header();
    if (cookie) headers.Cookie = cookie;

    let rawBody;
    if (options.form) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      rawBody = new URLSearchParams(options.form).toString();
    }

    const baseOptions = {
      method,
      url,
      headers,
      query: options.params,
      timeoutMs: 20000,
      responseType: 'text',
    };

    let response;
    try {
      response = followRedirects
        ? await this.a.request({ ...baseOptions, rawBody })
        : await this.a.ctx.http.request({
            ...baseOptions,
            body: rawBody,
            followRedirects: false,
          });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    this.jar.setFromResponse(response);
    return response;
  }

  /**
   * 取微信用户资料密文，写入 tokenLogin 需要的 userInfo cookie。
   * 青龙通过 wx_server /wx/getuserinfo 获取；平台改用 YYB 的
   * operateWxData(webapi_getuserinfo)，返回字段与青龙脚本一致：
   * {cloud_id, encryptedData, iv, signature, data}。
   */
  async getUserInfoBlob() {
    try {
      const response = await this.a.ctx.yyb.operateWxData({
        app_id: MINI_APP_ID,
        payload: {
          api_name: 'webapi_getuserinfo',
          data: {},
          env: 1,
          with_credentials: true,
        },
      });
      const data =
        response && typeof response === 'object'
          ? response.data?.result ?? response.result ?? response.data ?? null
          : null;
      if (!data || !data.encryptedData) {
        this.a.ctx.log.warn('YYB 未返回微信用户资料密文，将尝试无 userInfo 登录');
        return null;
      }
      let profile = {};
      try {
        profile = JSON.parse(data.data);
      } catch (error) {
        profile = {};
      }
      return {
        cloudID: data.cloud_id,
        encryptedData: data.encryptedData,
        iv: data.iv,
        signature: data.signature,
        userInfo: profile,
        rawData: data.data,
        errMsg: 'getUserInfo:ok',
      };
    } catch (error) {
      this.a.ctx.log.warn(
        '获取微信用户资料密文失败：' + (error && error.message ? error.message : String(error)),
      );
      return null;
    }
  }

  async loadCachedSession() {
    const cached = await this.a.cacheGet('auth', null);
    if (!cached || !cached.passToken || !cached.userId) return null;
    return {
      passToken: String(cached.passToken),
      userId: String(cached.userId),
      cUserId: String(cached.cUserId || ''),
    };
  }

  async saveCachedSession(session) {
    await this.a.cacheSet(
      'auth',
      {
        passToken: session.passToken,
        userId: session.userId,
        cUserId: session.cUserId,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const userInfoBlob = await this.getUserInfoBlob();
    this.jar.set('deviceId', 'wp_' + this.a.ctx.crypto.uuid());

    // 1) 微信 code 换 wxSToken
    const r1 = await this.request('POST', `${ACCOUNT_HOST}/pass/sns/wxapp/v2/code`, {
      form: {
        code,
        appid: MINI_APP_ID,
        sid: SID,
        userInfo: 'true',
        _locale: 'zh_CN',
      },
    });
    const b1 = parseXiaomiJson(responseText(r1));
    if (Number(b1.code) !== 0) {
      const desc = b1.description || b1.desc || b1.message || short(b1);
      throw new NoAccountError(`微信换取小米登录票据失败(code=${b1.code}, ${desc})`);
    }
    const wxSToken = b1.data && b1.data.wxSToken;
    if (!wxSToken) throw new NoAccountError(`小米登录响应缺少 wxSToken：${short(b1)}`);
    this.jar.set('wxSToken', wxSToken);
    // 关键：userInfo cookie 缺失时 tokenLogin 可能 302；有密文时按原脚本写入。
    if (userInfoBlob) this.jar.set('userInfo', encodeURIComponent(JSON.stringify(userInfoBlob)));

    // 2) 建立小米账号会话，不跟随重定向
    const r2 = await this.request(
      'POST',
      `${ACCOUNT_HOST}/pass/sns/wxapp/v3/tokenLogin`,
      {
        form: {
          sid: SID,
          appid: MINI_APP_ID,
          callback: '',
          authType: '1',
          wxSToken,
          _locale: 'zh_CN',
        },
      },
      false,
    );

    let session;
    if (r2.status >= 300 && r2.status < 400) {
      const cached = await this.loadCachedSession();
      if (!cached) {
        throw new FirstLoginRequiredError(
          '小米账号已有登录态，但缺少首登票据；请先在小程序内完成登录/注册，若仍失败需人工补录 passToken 缓存',
        );
      }
      session = cached;
      this.a.ctx.log.info('已加载缓存的小米会话票据');
    } else {
      const b2 = parseXiaomiJson(responseText(r2));
      if (!b2.passToken) {
        if (Number(b2.code) === 20003) {
          throw new NoAccountError(`小米账号不存在(20003 ${b2.description || '用户不存在'})`);
        }
        if (Number(b2.code) === 24023) {
          throw new NotActivatedError('小米账号未设置密码(24023 用户密码未设置)');
        }
        throw new ApiError(`小米会话建立失败：${short(b2)}`, b2.code, r2.status);
      }
      session = {
        passToken: String(b2.passToken),
        userId: String(b2.userId || ''),
        cUserId: String(b2.cUserId || ''),
      };
      await this.saveCachedSession(session);
    }

    for (const key of ['passToken', 'userId', 'cUserId']) {
      if (session[key]) this.jar.set(key, session[key]);
    }

    // 3) serviceLogin 拿 STS 跳转地址
    const r3 = await this.request('GET', `${ACCOUNT_HOST}/pass/serviceLogin`, {
      params: { sid: SID, _json: 'true', _locale: 'zh_CN' },
    });
    const b3 = parseXiaomiJson(responseText(r3));
    const stsUrl = b3.location;
    if (Number(b3.code) !== 0 || !stsUrl) {
      throw new SessionExpiredError(`serviceLogin 失败：${short(b3)}`);
    }

    // 4) STS 登录，拿 wx_vip_ph 社区会话票据
    const r4 = await this.request('GET', stsUrl);
    const b4 = parseXiaomiJson(responseText(r4));
    if (b4.S !== 'OK') throw new SessionExpiredError(`STS 登录失败：${short(b4)}`);
    const ph = this.jar.get('wx_vip_ph');
    if (!ph) throw new SessionExpiredError(`STS 未返回 wx_vip_ph：${short(b4)}`);
    this.ph = ph;
    this.a.ctx.log.info('登录成功');
  }

  async apiGet(apiPath) {
    const response = await this.request('GET', `${API_BASE}${apiPath}`, {
      params: { wx_vip_ph: this.ph },
    });
    return parseXiaomiJson(responseText(response));
  }

  async apiPostForm(apiPath, form) {
    const response = await this.request('POST', `${API_BASE}${apiPath}`, {
      params: { wx_vip_ph: this.ph },
      form,
    });
    return parseXiaomiJson(responseText(response));
  }

  async sign() {
    const status = await this.apiGet('/mtop/planet/wechat/checkin/mypagedata');
    if (Number(status.code) === 401) {
      throw new SessionExpiredError('小米登录态无效：' + short(status));
    }

    const buttons = (status.entity && status.entity.data) || [];
    const alreadyDone =
      Array.isArray(buttons) &&
      buttons.some(
        (item) =>
          item &&
          item.title === '每日签到' &&
          item.buttons &&
          item.buttons[0] &&
          item.buttons[0].button === '已签到',
      );
    if (alreadyDone) {
      return { ok: true, alreadyDone: true, message: '今日已签到' };
    }

    const result = await this.apiPostForm(
      '/mtop/planet/wechat/member/addCommunityGrowUpPointByActionV2',
      { action: 'WECHAT_CHECKIN_TASK' },
    );

    if (result.message === 'success') {
      const entity = result.entity || {};
      return {
        ok: true,
        alreadyDone: false,
        message: '签到成功' + (entity.title ? `，${entity.title}` : '，获得成长值'),
      };
    }

    const message = result.message || result.description || result.desc || short(result);
    if (/已签|签到过|重复|已完成/.test(String(message))) {
      return { ok: true, alreadyDone: true, message: `今日已签到（${message}）` };
    }
    return { ok: false, alreadyDone: false, message: `签到失败：${message}` };
  }

  async run() {
    await this.login();
    return this.sign();
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new XmsqTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof NoAccountError || error instanceof NotActivatedError) {
        throw ctx.manualRequired(error.message, { details: { action: 'register' } });
      }
      if (error instanceof FirstLoginRequiredError) {
        throw ctx.manualRequired(error.message, { details: { action: 'register' } });
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || '小米会话已过期'));
      }
      throw error;
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      data: { miniAppId: MINI_APP_ID },
    };
  },
  XmsqTask,
  __test: { parseXiaomiJson, responseText, CookieJar, short },
};
