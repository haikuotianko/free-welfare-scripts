'use strict';

/**
 * 塔斯汀点餐小程序注册。
 *
 * 流程：
 *   - 先用 wx.login code 换取 user-token
 *   - 查询会员信息，已有手机号则视为已注册
 *   - 未注册时通过 YYB 获取手机号授权的 encryptedData/iv
 *   - POST /intelligence/member/complete/sign 完成手机号绑定注册
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx557473f23153a429';
const BASE_URL = 'https://sss-web.tastientech.com/api';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI ' +
  'MiniProgramEnv/Windows WindowsWechat/WMPF WindowsWechat(0x63090a13) ' +
  'UnifiedPCWindowsWechat(0xf254173b) XWEB/19027';

function messageOf(body) {
  return String((body && (body.msg || body.message)) || '').trim();
}

class TastienApi {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
  }

  headers(token) {
    return {
      channel: '1',
      version: '3.59.1',
      'Content-Type': 'application/json',
      Referer: `https://servicewechat.com/${MINI_APP_ID}/566/page-frame.html`,
      'User-Agent': USER_AGENT,
      ...(token ? { 'user-token': token } : {}),
    };
  }

  async request(path, options) {
    const settings = options || {};
    const method = String(settings.method || 'POST').toUpperCase();
    const response = await this.a.request({
      method,
      url: BASE_URL + path,
      headers: this.headers(settings.token),
      ...(method === 'GET' || method === 'HEAD'
        ? {}
        : { body: settings.body === undefined ? {} : settings.body }),
      timeoutMs: 20000,
    });

    const body = response.data;
    if (response.status !== 200) {
      throw new Error(`HTTP ${response.status}：${messageOf(body) || '请求失败'}`);
    }
    if (!body || typeof body !== 'object') {
      throw new Error('接口返回不是 JSON');
    }
    return { status: response.status, body };
  }

  async login() {
    const jsCode = await this.a.getCode({ appId: MINI_APP_ID });
    const response = await this.request('/intelligence/member/login', {
      method: 'POST',
      body: {
        jsCode,
        memberSource: 'VX',
        memberSourceChannel: 'WX',
      },
    });
    if (response.body.code !== 200) {
      throw new Error('登录失败：' + (messageOf(response.body) || `code=${response.body.code}`));
    }
    const token = String((response.body.result && response.body.result.token) || '').trim();
    if (!token) {
      throw new Error('登录未返回 token');
    }
    this.token = token;
    await this.a.cacheSet(
      'auth',
      { token, updatedAt: new Date().toISOString() },
      7 * 86400,
    );
    this.a.ctx.log.info('登录成功');
  }

  async getMember() {
    const response = await this.request('/minic/shop/intelligence/member/getMemberDetail/signAndPoint', {
      method: 'POST',
      token: this.token,
      body: {},
    });
    if (response.body.code !== 200) {
      throw new Error('读取会员信息失败：' + (messageOf(response.body) || `code=${response.body.code}`));
    }
    return response.body.result || {};
  }

  /** 优先用缓存 token 读取会员；失败后重新登录。 */
  async loginAndGetMember() {
    const cache = await this.a.cacheGet('auth', {});
    if (cache && cache.token) {
      this.token = String(cache.token);
      try {
        const member = await this.getMember();
        this.a.ctx.log.info('使用缓存 token');
        return member;
      } catch (error) {
        this.a.ctx.log.warn('缓存 token 失效，重新登录');
        this.token = '';
      }
    }
    await this.login();
    return this.getMember();
  }
}

function isRegistered(memberInfo) {
  return Boolean(memberInfo && memberInfo.phone && !memberInfo.logOff);
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const api = new TastienApi(adapter);

    const member = await api.loginAndGetMember();
    const memberInfo = member.memberInfo || {};
    if (isRegistered(memberInfo)) {
      return {
        ok: true,
        message: '账号已注册，无需重复注册',
        data: {
          memberId: memberInfo.id,
          nickName: memberInfo.nickName || null,
        },
      };
    }

    ctx.log.info('账号未注册，开始手机号授权注册');
    const jsCode = await adapter.getCode({ appId: MINI_APP_ID });
    let phoneAuth = null;
    try {
      phoneAuth = await ctx.yyb.getPhoneAuth({ appId: MINI_APP_ID });
    } catch (error) {
      throw ctx.manualRequired('获取手机号授权失败：' + (error && error.message ? error.message : String(error)), {
        details: { action: 'register', step: 'getPhoneAuth' },
      });
    }

    const encryptedUserInfo = String(
      (phoneAuth && (phoneAuth.encryptedData || phoneAuth.encryptedUserInfo)) || '',
    ).trim();
    const ivForUserInfo = String((phoneAuth && phoneAuth.iv) || '').trim();
    if (!encryptedUserInfo || !ivForUserInfo) {
      throw ctx.manualRequired('YYB 未返回手机号 encryptedData/iv，无法完成塔斯汀注册', {
        details: {
          action: 'register',
          step: 'getPhoneAuth',
          keys: phoneAuth && typeof phoneAuth === 'object' ? Object.keys(phoneAuth) : [],
        },
      });
    }

    const response = await api.request('/intelligence/member/complete/sign', {
      method: 'POST',
      body: {
        encryptedUserInfo,
        ivForUserInfo,
        jsCode,
      },
    });
    if (response.body.code !== 200) {
      throw ctx.manualRequired(
        '注册失败：' + (messageOf(response.body) || `code=${response.body.code}`),
        { details: { action: 'register', step: 'complete', status: response.body.code } },
      );
    }

    // 注册接口可能换发新 token，重新登录确认会员信息。
    await api.login();
    const latest = await api.getMember();
    const latestInfo = latest.memberInfo || {};
    if (!isRegistered(latestInfo)) {
      throw ctx.manualRequired('注册接口返回成功，但会员信息仍没有手机号，请在小程序内重试', {
        details: { action: 'register', step: 'verify' },
      });
    }

    return {
      ok: true,
      message: '注册成功',
      data: {
        memberId: latestInfo.id,
        nickName: latestInfo.nickName || null,
        memberCode: latestInfo.memberCode || null,
      },
    };
  },
};
