'use strict';

/**
 * 唯品会小程序每日签到（唯品币签到）。
 *
 * 迁移自青龙脚本 wxapp/wph.js，接口、请求头与加密保持不变：
 *   1. POST https://mapi.vip.com/vips-mobile/rest/auth/third_party/trylogin/v1?api_key=
 *          -> code==1，data.tokenId（VIP_TANK）、data.userId
 *   2. POST https://weixin-api.vip.com/v4/LiteApp/getUserInfo?api_key=
 *          -> code==0，data.openid（唯品会侧 openid）、data.unionid
 *   3. POST https://act-ug.vip.com/checkInAward/withSign/info?api_key=
 *   4. POST https://act-ug.vip.com/checkInAward/withSign/checkin?api_key=
 *
 * 签到接口签名（保留原脚本）：
 *   secret    = AES-128-CBC-decrypt(base64(SIGN_SECRET_ENC), key="weixin_smallmina",
 *               iv="weixin"+10*0x00)
 *   paramHash = sha1(参数 key 升序，剔除 api_key，拼 k=v&...，对象值 JSON.stringify)
 *   api_sign  = sha1(path + paramHash + VIP_TANK + marsCid + secret)
 *   Authorization: OAuth api_sign=<api_sign>
 *   Cookie: mars_cid / userId / warehouse / VIP_TANK / wap_consumer
 *   X-Traceid: <cookie>;__need_sign=1
 *
 * marsCid 是设备号，首次生成后按账号缓存复用（登录与签名必须一致）。
 * 登录 1 和登录 2 各消耗一个未使用的 wx.login code，因此分别调用 getCode。
 *
 * 原脚本没有注册流程，trylogin 返回 70202 / “没有绑定唯品会账户”时抛
 * ctx.manualRequired(..., { details: { action: 'register' } })。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxe9714e742209d35f';
const PACKAGE_VERSION = '1371';
const API_KEY = 'ce29a51aa5c94a318755b2529dcb8e0b';
const HASH = 'ptx26';
const ACT_ID = 'H3gRnE1Xi18=';
const SIGN_SECRET_ENC =
  'Ql4mW09F3urBNdzBLfK6UuRTqj22Bta7eEKTO7n5jFf9uU6FZZmcfe/gurOAOB+o';
const DEFAULT_WAREHOUSE = 'VIP_NH';
const DEFAULT_PROVINCE = '104104';
const DEFAULT_AREA = '104104101';
const CACHE_KEY = 'auth';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI MiniProgramEnv/Windows WindowsWechat/WMPF';

const TRYLOGIN_URL =
  'https://mapi.vip.com/vips-mobile/rest/auth/third_party/trylogin/v1';
const VIP_USERINFO_URL = 'https://weixin-api.vip.com/v4/LiteApp/getUserInfo';
const SIGN_INFO_URL = 'https://act-ug.vip.com/checkInAward/withSign/info';
const SIGN_URL = 'https://act-ug.vip.com/checkInAward/withSign/checkin';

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

/** 微信号未绑定唯品会账户。 */
class RegisterRequiredError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RegisterRequiredError';
    this.details = details || { action: 'register' };
  }
}

function short(value, max = 300) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

function mask(value) {
  const text = String(value || '');
  if (!text) return '';
  if (text.length <= 12) return `${text.slice(0, 3)}***`;
  return `${text.slice(0, 6)}***${text.slice(-6)}`;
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

/** @wxnpm/wx-randcode 同款格式：13 位时间戳_32 位 hex（含校验位）。 */
function createMarsCid(crypto) {
  const timestamp = Date.now().toString();
  const randomHex = crypto.randomBytes(16, 'hex');
  let sum = [...timestamp].reduce((total, value) => total + Number(value), 0);
  const checksumIndex = sum % 32;
  for (let i = 0; i < randomHex.length; i += 1) {
    if (i !== checksumIndex) sum += parseInt(randomHex[i], 16);
  }
  const checksum = (sum % 16).toString(16);
  return (
    `${timestamp}_` +
    `${randomHex.slice(0, checksumIndex)}${checksum}${randomHex.slice(checksumIndex + 1)}`
  );
}

function normalizeMarsCid(crypto, value) {
  const candidate = String(value || '').trim();
  return /^\d{13}_[0-9a-f]{32}$/i.test(candidate) ? candidate : createMarsCid(crypto);
}

/** 原脚本 aesDecryptBase64：key=weixin_smallmina，iv=weixin+10*0x00。 */
function aesDecryptBase64(crypto, text) {
  return crypto.aesDecrypt(text, 'weixin_smallmina', {
    mode: 'cbc',
    iv: 'weixin' + '\u0000'.repeat(10),
    keyEncoding: 'utf8',
    output: 'base64',
  });
}

function form(data = {}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined || value === null) continue;
    params.append(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
  }
  return params.toString();
}

function findToday(info) {
  const list = Array.isArray(info && info.checkInList) ? info.checkInList : [];
  return list.find((item) => Number(item && item.isCheckInDay) === 1) || {};
}

class WphTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.userId = '';
    this.vipOpenid = '';
    this.unionid = '';
    this.marsCid = '';
    this.signSecretValue = '';
  }

  log(text) {
    this.a.ctx.log.info(text);
  }

  baseData() {
    return {
      app_name: 'shop_weixin_mina',
      client: 'wechat_mini_program',
      source_app: 'shop_weixin_mina',
      api_key: API_KEY,
      app_version: '4.0',
      client_type: 'wap',
      format: 'json',
      mobile_platform: '2',
      ver: '2.0',
      standby_id: 'native',
      union_mark: '',
      sd_tuijian: '',
      mobile_channel: 'nature',
      mars_cid: this.marsCid,
      warehouse: DEFAULT_WAREHOUSE,
      fdc_area_id: DEFAULT_AREA,
      province_id: DEFAULT_PROVINCE,
      wap_consumer: 'A1',
      t: Math.floor(Date.now() / 1000),
      net: 'WIFI',
      width: 375,
      height: 667,
      phone_model: 'Windows',
      phone_brand: 'microsoft',
      sys_version: 'Windows 10',
      is_default_area: '1',
      app_theme_mode: '0',
      app_theme_action: '0',
      req_scene: 0,
    };
  }

  cookie() {
    return [
      `mars_cid=${this.marsCid}`,
      this.userId ? `userId=${this.userId}` : '',
      `warehouse=${DEFAULT_WAREHOUSE}`,
      this.token ? `VIP_TANK=${this.token}` : '',
      'wap_consumer=A1',
    ]
      .filter(Boolean)
      .join(';');
  }

  paramHash(data = {}) {
    const sorted = Object.keys(data)
      .sort()
      .reduce((obj, key) => {
        obj[key] = data[key];
        return obj;
      }, {});
    const text = Object.keys(sorted)
      .filter((key) => key !== 'api_key')
      .map((key) => {
        let value = sorted[key];
        if (typeof value === 'object') value = JSON.stringify(value);
        return `${key}=${value}`;
      })
      .join('&');
    return this.a.ctx.crypto.sha1(text);
  }

  signSecret() {
    if (!this.signSecretValue) {
      this.signSecretValue = aesDecryptBase64(this.a.ctx.crypto, SIGN_SECRET_ENC);
    }
    return this.signSecretValue;
  }

  signedHeaders(url, data) {
    const pathOnly = url.replace(/^http(s)?:\/\/.*?\//, '/');
    const apiSign = this.a.ctx.crypto.sha1(
      `${pathOnly}${this.paramHash(data)}${this.token}${this.marsCid}${this.signSecret()}`,
    );
    const cookie = this.cookie();
    return {
      'Content-Type': 'application/x-www-form-urlencoded',
      Cookie: cookie,
      'X-Traceid': `${cookie};__need_sign=1`,
      Authorization: `OAuth api_sign=${apiSign}`,
    };
  }

  async request(url, data, headers) {
    const response = await this.a.request({
      method: 'POST',
      url,
      headers: {
        Accept: 'application/json, text/plain, */*',
        'User-Agent': USER_AGENT,
        Referer: `https://servicewechat.com/${MINI_APP_ID}/${PACKAGE_VERSION}/page-frame.html`,
        ...(headers || {}),
      },
      rawBody: form(data),
      timeoutMs: 30000,
    });
    return {
      status: response.status,
      data: objectOrJson(response.data, response.text),
    };
  }

  async getCode() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    if (!code || typeof code !== 'string') throw new ApiError('YYB 未返回 code');
    return code;
  }

  /** 登录 1：trylogin -> VIP_TANK + userId。 */
  async autoLogin(code) {
    const data = {
      ...this.baseData(),
      hash: HASH,
      code,
      event: 2,
      deviceId: this.marsCid,
      context: JSON.stringify({ iv: '', encryptedData: '' }),
      source_app_type: 'shop_weixin_mina',
      login_type: 'WEIXIN_SMALL_APP',
      third_type: 'WEIXIN',
    };
    const { status, data: res } = await this.request(
      `${TRYLOGIN_URL}?api_key=${API_KEY}`,
      data,
      {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: this.cookie(),
      },
    );
    const result = res && res.data ? res.data : {};
    if (status !== 200 || Number(res && res.code) !== 1 || !result.tokenId) {
      const msg = String((res && res.msg) || '');
      if (Number(res && res.code) === 70202 || /没有绑定|未绑定|绑定唯品会/.test(msg)) {
        throw new RegisterRequiredError('未绑定唯品会账户：' + (msg || short(res)), {
          action: 'register',
        });
      }
      throw new ApiError(`自动登录失败 HTTP ${status}：${short(res)}`, res && res.code, status);
    }
    this.token = String(result.tokenId);
    this.userId = String(result.userId || '');
    this.log(`登录成功 userId=${this.userId || '-'}`);
  }

  /** 登录 2：getUserInfo -> 唯品会侧 openid（服务端由 code 派生，非明文微信 openid）。 */
  async getVipWechatInfo(code) {
    const data = { ...this.baseData(), code, iv: '', encryptedData: '', hash: HASH };
    const { status, data: res } = await this.request(
      `${VIP_USERINFO_URL}?api_key=${API_KEY}`,
      data,
      {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: this.cookie(),
      },
    );
    const result = res && res.data ? res.data : {};
    if (status !== 200 || Number(res && res.code) !== 0 || !result.openid) {
      throw new ApiError(`获取唯品会openid失败 HTTP ${status}：${short(res)}`, res && res.code, status);
    }
    this.vipOpenid = String(result.openid);
    this.unionid = result.unionid || this.unionid;
    this.log(`唯品会openid获取成功：${mask(this.vipOpenid)}`);
  }

  async saveCache() {
    await this.a.cacheSet(
      CACHE_KEY,
      {
        token: this.token,
        userId: this.userId,
        vipOpenid: this.vipOpenid,
        unionid: this.unionid,
        marsCid: this.marsCid,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async loadCache() {
    const cached = await this.a.cacheGet(CACHE_KEY, null);
    this.marsCid = normalizeMarsCid(this.a.ctx.crypto, cached && cached.marsCid);
    if (!cached) return false;
    this.token = this.token || cached.token || '';
    this.userId = this.userId || cached.userId || '';
    this.vipOpenid = this.vipOpenid || cached.vipOpenid || '';
    this.unionid = this.unionid || cached.unionid || '';
    return Boolean(this.token && this.userId && this.vipOpenid);
  }

  /** 原脚本 removeLoginCache：只清 token/userId，保留设备号与 vipOpenid。 */
  async removeLoginCache() {
    this.token = '';
    this.userId = '';
    await this.a.cacheSet(
      CACHE_KEY,
      {
        vipOpenid: this.vipOpenid,
        unionid: this.unionid,
        marsCid: this.marsCid,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async login() {
    // trylogin 与 getUserInfo 各自需要一个未消耗的 wx.login code，分别取。
    const code1 = await this.getCode();
    await this.autoLogin(code1);
    await this.saveCache();
    const code2 = await this.getCode();
    await this.getVipWechatInfo(code2);
    await this.saveCache();
  }

  async ensureLogin() {
    if (await this.loadCache()) {
      this.log(`使用缓存登录态 userId=${this.userId}`);
      await this.saveCache();
      return;
    }
    await this.login();
  }

  async signInfo() {
    const data = { ...this.baseData(), openid: this.vipOpenid, actId: ACT_ID, biz_code: 'old' };
    const { status, data: res } = await this.request(
      `${SIGN_INFO_URL}?api_key=${API_KEY}`,
      data,
      this.signedHeaders(SIGN_INFO_URL, data),
    );
    if (status !== 200 || Number(res && res.code) !== 1) {
      const code = Number(res && res.code);
      if (code === 10013 || code === -2) {
        await this.removeLoginCache();
        throw new SessionExpiredError(`签到查询返回会话失效：${short(res)}`);
      }
      throw new ApiError(`签到查询失败 HTTP ${status}：${short(res)}`, res && res.code, status);
    }
    const info = (res && res.data) || {};
    const today = findToday(info);
    this.log(
      `签到信息: 今日${Number(today.isCheckIn) === 1 ? '已签' : '未签'}，` +
        `累计${info.numTotal === undefined ? '-' : info.numTotal}天，` +
        `连续${info.nonStopNum === undefined ? '-' : info.nonStopNum}天，` +
        `已得唯品币${info.awardVipcoinTotal === undefined ? '-' : info.awardVipcoinTotal}`,
    );
    return info;
  }

  async doCheckin() {
    const data = { ...this.baseData(), openid: this.vipOpenid, actId: ACT_ID, biz_code: 'old' };
    const { status, data: res } = await this.request(
      `${SIGN_URL}?api_key=${API_KEY}`,
      data,
      this.signedHeaders(SIGN_URL, data),
    );
    if (status !== 200 || Number(res && res.code) !== 1) {
      const code = Number(res && res.code);
      const msg = String((res && (res.msg || res.msgSpecial)) || '');
      if (/已签|重复|already/i.test(msg)) {
        this.log(`今日已签到（${msg}）`);
        return { alreadyDone: true, message: `今日已签到（${msg}）`, data: null };
      }
      if (code === 10013 || code === -2) {
        await this.removeLoginCache();
        throw new SessionExpiredError(`签到返回会话失效：${short(res)}`);
      }
      throw new ApiError(`签到失败 HTTP ${status}：${short(res)}`, res && res.code, status);
    }
    const result = (res && res.data) || {};
    const award =
      result.awardAmount !== undefined && result.awardAmount !== null
        ? result.awardAmount
        : result.awardValDesc || '唯品币';
    this.log(
      `签到成功，获得${award}，累计${result.numTotal === undefined ? '-' : result.numTotal}天，` +
        `连续${result.nonStopNum === undefined ? '-' : result.nonStopNum}天`,
    );
    return {
      alreadyDone: false,
      message: `签到成功，获得${award}`,
      data: {
        award,
        numTotal: result.numTotal === undefined ? null : result.numTotal,
        nonStopNum: result.nonStopNum === undefined ? null : result.nonStopNum,
      },
    };
  }

  async sign() {
    const before = await this.signInfo();
    const today = findToday(before);
    if (Number(today.isCheckIn) === 1) {
      this.log('今日已签到');
      return {
        ok: true,
        alreadyDone: true,
        message: '今日已签到',
        data: {
          numTotal: before.numTotal === undefined ? null : before.numTotal,
          nonStopNum: before.nonStopNum === undefined ? null : before.nonStopNum,
          awardVipcoinTotal:
            before.awardVipcoinTotal === undefined ? null : before.awardVipcoinTotal,
        },
      };
    }

    const result = await this.doCheckin();
    let latest = null;
    try {
      latest = await this.signInfo();
    } catch (error) {
      this.log('签到后状态刷新失败：' + (error.message || error));
    }
    const info = latest || before;
    return {
      ok: true,
      alreadyDone: result.alreadyDone,
      message: result.message,
      data: {
        award: result.data ? result.data.award : null,
        numTotal: info.numTotal === undefined ? null : info.numTotal,
        nonStopNum: info.nonStopNum === undefined ? null : info.nonStopNum,
        awardVipcoinTotal:
          info.awardVipcoinTotal === undefined ? null : info.awardVipcoinTotal,
      },
    };
  }

  async run() {
    await this.ensureLogin();
    try {
      const result = await this.sign();
      await this.saveCache();
      return result;
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) throw error;
      this.log('会话失效，重新登录后重试');
      this.token = '';
      this.userId = '';
      this.vipOpenid = '';
      this.unionid = '';
      await this.login();
      const result = await this.sign();
      await this.saveCache();
      return result;
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new WphTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired(error.message, {
          details: error.details || { action: 'register' },
        });
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('唯品会登录态失效：' + (error.message || '会话已过期'));
      }
      throw error;
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      data: result.data,
    };
  },
  WphTask,
  __test: {
    aesDecryptBase64,
    createMarsCid,
    findToday,
    form,
    normalizeMarsCid,
    objectOrJson,
  },
};
