'use strict';

/**
 * 纳爱斯品质生活小程序每日签到。
 *
 * 迁移自青龙脚本 wxapp/nice.js，接口、请求头与加密保持不变：
 *   - code -> POST /v2/user_login 换 token（跳过 token 字段）
 *   - POST /m/user 取会员信息（member_id / phone）
 *   - POST /u/signinlog 取签到状态与总积分（member_sign_info.sign_today / zongCoin）
 *   - POST /u/signin 签到（body.data.coin 为本次积分）
 *
 * 请求体加密（原脚本 encryptPayload）：
 *   t    = 当前秒级时间戳
 *   date = 北京时间 "YYYY-MM-DD HH:mm:ss"
 *   key  = md5(SALT + date + t)[8..24]
 *   iv   = md5(date + t + SALT)[8..24]
 *   body = AES-128-CBC(零填充到 16 字节倍数, 关闭 PKCS7) -> base64
 *   外层 = { encode, t, bd: 2655 }
 * 平台 ctx.crypto.aesEncrypt 固定走 PKCS7 填充，无法复现零填充，因此这里只用
 * ctx.crypto.md5 派生 key/iv，AES 由 require('crypto') 完成（平台白名单允许）。
 *
 * 业务成功码：flag === 0；data.reason === 'unlogin' 视为登录态失效。
 */

const nodeCrypto = require('crypto');
const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx231879a144b5879e';
const PAGE_VERSION = '306';
const API_BASE = 'https://m.pailifan.com/xcx';
const BRAND_ID = 2655;
const ENCRYPT_SALT = 'tMFw=RXrEF7y^=7QXy2h2C_g_^';
const DEFAULT_USER_INFO = {
  nickName: '微信用户',
  gender: 0,
  language: 'zh_CN',
  city: '',
  province: '',
  country: '',
  avatarUrl: '',
};
const LOGIN_CONTEXT = { userSource: { scene: 1001 }, equipment: 'Windows', scene: 1001 };
const CACHE_KEY = 'auth';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) MicroMessenger/3.9.12 MiniProgramEnv/Windows WindowsWechat/WMPF';

/** 业务或网络错误。 */
class ApiError extends Error {
  constructor(message, flag, status) {
    super(message);
    this.name = 'ApiError';
    this.flag = flag;
    this.status = status;
  }
}

/** 登录态失效，需要重新取 code。 */
class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

/** 账号未在纳爱斯品质生活小程序注册过。 */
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

/** 原脚本的登录态判断。 */
function isTokenError(message) {
  return /40313|40317|unlogin|token|登录|授权|invalid/i.test(String(message || ''));
}

/** 北京时间 "YYYY-MM-DD HH:mm:ss"（原脚本用本地时间，青龙默认 Asia/Shanghai）。 */
function beijingDateTime(timestamp) {
  const date = new Date((timestamp + 8 * 3600) * 1000);
  const pad = (value) => String(value).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`
  );
}

/** 零填充到 16 字节倍数（原脚本 zeroPad）。 */
function zeroPad(buffer) {
  const rest = buffer.length % 16;
  if (rest === 0) return buffer;
  return Buffer.concat([buffer, Buffer.alloc(16 - rest)]);
}

/** 原脚本的请求体加密，保持零填充 + 关闭 PKCS7。 */
function encryptPayload(cryptoApi, data) {
  const t = Math.floor(Date.now() / 1000);
  const date = beijingDateTime(t);
  const key = cryptoApi.md5(ENCRYPT_SALT + date + t).slice(8, 24);
  const iv = cryptoApi.md5(date + t + ENCRYPT_SALT).slice(8, 24);
  const cipher = nodeCrypto.createCipheriv(
    'aes-128-cbc',
    Buffer.from(key, 'utf8'),
    Buffer.from(iv, 'utf8'),
  );
  cipher.setAutoPadding(false);
  const input = zeroPad(Buffer.from(JSON.stringify(data), 'utf8'));
  const encode = Buffer.concat([cipher.update(input), cipher.final()]).toString('base64');
  return { encode, t, bd: BRAND_ID };
}

/** 从响应里取错误文案（data 可能是字符串或对象）。 */
function messageOf(result) {
  if (result === undefined || result === null) return '空响应';
  if (typeof result !== 'object') return String(result).slice(0, 200);
  const data = result.data;
  let nested = '';
  if (typeof data === 'string') nested = data;
  else if (data && typeof data === 'object') nested = data.msg || data.message || data.reason || '';
  return String(result.msg || nested || JSON.stringify(result).slice(0, 200));
}

class NiceTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.memberId = '';
    this.phone = '';
    this.todaySigned = false;
    this.showDay = 0;
    this.coins = null;
    this.registeredNow = false;
  }

  headers() {
    return {
      'User-Agent': USER_AGENT,
      Referer: `https://servicewechat.com/${MINI_APP_ID}/${PAGE_VERSION}/page-frame.html`,
      Accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/json',
      VERSION: '2022072802',
      brand: 'devtools',
      model: 'Windows',
      platform: 'windows',
      system: 'Windows 10',
      deviceOrientation: 'portrait',
      version: '8.0.5',
      size: '414,896',
    };
  }

  async request(apiPath, data, options = {}) {
    const payload = {
      ...(options.skipToken ? data : { token: this.token, ...data }),
      b: BRAND_ID,
      lat: data && data.lat !== undefined ? data.lat : '',
      lng: data && data.lng !== undefined ? data.lng : '',
    };

    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        url: API_BASE + apiPath,
        headers: this.headers(),
        body: encryptPayload(this.a.ctx.crypto, payload),
        timeoutMs: 15000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), undefined, error.status);
    }

    const result = response.data;
    if (response.status !== 200) {
      throw new ApiError(
        'HTTP ' + response.status + '：' + JSON.stringify(result).slice(0, 200),
        result && result.flag,
        response.status,
      );
    }
    if (!result || Number(result.flag) !== 0) {
      const message = messageOf(result);
      const error = new ApiError(message, result && result.flag, response.status);
      if (isTokenError(message)) throw new SessionExpiredError(message);
      throw error;
    }
    const body = result.data;
    if (body && typeof body === 'object' && body.reason === 'unlogin') {
      throw new SessionExpiredError('unlogin');
    }
    return body;
  }

  applyToken(data) {
    const source = data || {};
    this.token = String(source.token || source.accessToken || '');
    this.memberId = String(source.memberId || source.member_id || '');
    this.phone = String(source.phone || source.mobile || '');
  }

  async loadCache() {
    const cached = await this.a.cacheGet(CACHE_KEY, null);
    if (cached && cached.token) {
      this.token = String(cached.token);
      this.memberId = String(cached.memberId || '');
      this.phone = String(cached.phone || '');
      return true;
    }
    return false;
  }

  async saveCache() {
    if (!this.token) return;
    await this.a.cacheSet(
      CACHE_KEY,
      {
        token: this.token,
        memberId: this.memberId,
        phone: this.phone,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    this.memberId = '';
    this.phone = '';
    this.todaySigned = false;
    await this.a.cacheDelete(CACHE_KEY);
  }

  maskPhone() {
    return String(this.phone || '').replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    let data;
    try {
      data = await this.request(
        '/v2/user_login',
        { token: '', code, userInfo: DEFAULT_USER_INFO, ...LOGIN_CONTEXT },
        { skipToken: true },
      );
    } catch (error) {
      if (error instanceof RegistrationError) throw error;
      const message = String(error.message || error);
      if (/未注册|不存在|未绑定|绑定|无会员|不是会员/i.test(message)) {
        throw new RegistrationError(message, { action: 'register' });
      }
      throw error;
    }

    this.applyToken({
      token: data && data.token,
      member_id: data && (data.u || data.member_id),
      phone: data && data.p,
    });

    if (!this.token) {
      this.a.ctx.log.info('账号未绑定手机号，尝试用 YYB 手机号授权自动注册');
      const bound = await this.bindPhone();
      this.applyToken({
        token: bound && bound.token,
        member_id: bound && (bound.u || bound.member_id),
        phone: bound && bound.p,
      });
    }

    if (!this.token) throw new RegistrationError('登录/注册未返回 token', { action: 'register' });
    await this.saveCache();
    this.a.ctx.log.info(
      '登录成功：' +
        (this.memberId || '未知') +
        ' ' +
        this.maskPhone() +
        (data && Number(data.status) === 0 ? '（手机号授权注册）' : ''),
    );
  }

  async bindPhone() {
    let auth;
    try {
      auth = await this.a.ctx.yyb.getPhoneAuth({ appId: MINI_APP_ID });
    } catch (error) {
      throw new RegistrationError(
        '获取手机号授权失败：' + (error && error.message ? error.message : String(error)),
        { action: 'register', step: 'getPhoneAuth' },
      );
    }
    const encryptedData = auth && String(auth.encryptedData || '');
    const iv = auth && String(auth.iv || '');
    if (!encryptedData || !iv) {
      throw new RegistrationError('YYB 未返回手机号授权密文', {
        action: 'register',
        step: 'getPhoneAuth',
        resultKeys: auth && typeof auth === 'object' ? Object.keys(auth) : [],
      });
    }
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const result = await this.request(
      '/v2/user_login',
      {
        token: '',
        encrypted_data_user: ' ',
        iv_user: ' ',
        encrypted_data_phone: encryptedData,
        iv_phone: iv,
        code,
        userInfo: DEFAULT_USER_INFO,
        lat: 0,
        lng: 0,
        ...LOGIN_CONTEXT,
      },
      { skipToken: true },
    );
    this.registeredNow = true;
    return result;
  }

  async getUser() {
    const data = await this.request('/m/user', {});
    const user = (data && data.user) || {};
    if (user.member_id || user.memberId) this.memberId = String(user.member_id || user.memberId);
    if (user.phone || user.mobile) this.phone = String(user.phone || user.mobile);
    await this.saveCache();
    this.a.ctx.log.info('用户：memberId=' + (this.memberId || '未知') + ' ' + this.maskPhone());
    return user;
  }

  async getSignLog(silent) {
    const data = await this.request('/u/signinlog', {});
    const info = (data && data.member_sign_info) || {};
    const showDay = numeric(info.show_day);
    const totalCoins = numeric(info.zongCoin !== undefined ? info.zongCoin : data && data.zongCoin);
    this.todaySigned = Number(info.sign_today || 0) === 1;
    this.showDay = showDay === null ? 0 : showDay;
    this.coins = totalCoins;
    if (!silent) {
      this.a.ctx.log.info(
        '签到状态：' +
          (this.todaySigned ? '今日已签' : '今日未签') +
          ' 连续' +
          this.showDay +
          '天 积分' +
          (totalCoins === null ? '未知' : totalCoins),
      );
    }
    return data;
  }

  async doSign() {
    if (this.todaySigned) return { alreadyDone: true, gained: null, message: '今日已签到' };
    let data;
    try {
      data = await this.request('/u/signin', { data: '2019-09-23' });
    } catch (error) {
      const message = String(error.message || error);
      if (/已签到|重复|already/i.test(message)) {
        this.todaySigned = true;
        return { alreadyDone: true, gained: null, message: '今日已签到' };
      }
      throw error;
    }
    const signData = (data && data.data) || data || {};
    const coin = numeric(signData.coin);
    const total = numeric(signData.total_coins);
    if (total !== null) this.coins = total;
    return {
      alreadyDone: false,
      gained: coin,
      message: '签到成功' + (coin === null ? '' : '，获得 ' + coin + ' 积分'),
    };
  }

  async execute() {
    await this.getUser();
    await this.getSignLog(false);
    const sign = await this.doSign();
    if (!sign.alreadyDone) await this.getSignLog(true);
    return {
      ok: true,
      alreadyDone: sign.alreadyDone,
      message: sign.message,
      gained: sign.gained,
      balance: this.coins,
      continuousDays: this.showDay,
      memberId: this.memberId,
    };
  }

  async run() {
    if (await this.loadCache()) {
      this.a.ctx.log.info('使用缓存 token');
      try {
        await this.getSignLog(true);
        return await this.execute();
      } catch (error) {
        if (!(error instanceof SessionExpiredError)) throw error;
        this.a.ctx.log.info('缓存 token 失效，重新取 code 登录');
        await this.clearCache();
      }
    }

    await this.login();
    try {
      return await this.execute();
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) throw error;
      this.a.ctx.log.info('登录态失效，重新取 code 登录后重试一次');
      await this.clearCache();
      await this.login();
      return this.execute();
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new NiceTask(adapter);
    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegistrationError) {
        throw ctx.manualRequired(error.message, { details: error.details || { action: 'register' } });
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    const balance = typeof result.balance === 'number' ? result.balance : null;
    if (balance !== null) {
      await ctx.points.sync({
        balance,
        estimated: false,
        rulesText: '纳爱斯品质生活每日签到得积分，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: {
        ...(balance === null ? {} : { pointsAfter: balance }),
        ...(typeof result.continuousDays === 'number' ? { continuousDays: result.continuousDays } : {}),
      },
      data: {
        balance,
        gained: result.gained,
        continuousDays: result.continuousDays,
        memberId: result.memberId || null,
      },
    };
  },
  NiceTask,
  RegistrationError,
  SessionExpiredError,
  __test: { numeric, isTokenError, beijingDateTime, zeroPad, encryptPayload, messageOf },
};
