'use strict';

/**
 * 塔斯汀点餐小程序每日签到。
 *
 * 流程：
 *   - wx.login code 换 user-token
 *   - 读取会员信息（手机号、昵称、积分）
 *   - 从积分商城签到 banner 解析当前签到活动 ID
 *   - 查询 /sign/member/signInfoV2，已签到则直接返回
 *   - 未签到则加密手机号后调用 /sign/member/signV2/sign
 */

const crypto = require('crypto');
const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx557473f23153a429';
const BASE_URL = 'https://sss-web.tastientech.com/api';
const FALLBACK_ACTIVITY_ID = 78;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI ' +
  'MiniProgramEnv/Windows WindowsWechat/WMPF WindowsWechat(0x63090a13) ' +
  'UnifiedPCWindowsWechat(0xf254173b) XWEB/19027';
const AES_KEY = 'aZ3uXd2hXupRxvHZ';
const AES_IV = '1513D520B9C1459C';

function messageOf(body) {
  return String((body && (body.msg || body.message)) || '').trim();
}

function encryptPhone(value) {
  if (!value) return value;
  const cipher = crypto.createCipheriv(
    'aes-128-cbc',
    Buffer.from(AES_KEY, 'utf8'),
    Buffer.from(AES_IV, 'utf8'),
  );
  const encrypted = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
  return encrypted.toString('base64').replace(/\+/g, '%2B').replace(/\//g, '%2F');
}

function isAlreadySigned(message) {
  return /已签|已经签|签到过|重复|今日已签|今天已签/.test(String(message || ''));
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

  async getBanners(memberInfo) {
    const response = await this.request('/minic/shop/intelligence/banner/c/list/sign', {
      method: 'POST',
      token: this.token,
      body: {
        phone: encryptPhone(memberInfo.phone),
        nickName: memberInfo.nickName || '',
        gender: memberInfo.gender || 0,
        birthday: memberInfo.birthday || '',
        lat: 23.1,
        lon: 113.6,
      },
    });
    if (response.body.code !== 200) return [];
    return Array.isArray(response.body.result) ? response.body.result : [];
  }

  async resolveActivityId(memberInfo) {
    try {
      const banners = await this.getBanners(memberInfo);
      const signBanner = banners.find((item) => item && item.jumpCode === 'SIGN');
      if (signBanner && signBanner.jumpPara) {
        const parsed = JSON.parse(signBanner.jumpPara);
        const id = Number(parsed && parsed.activityId);
        if (Number.isFinite(id) && id > 0) return id;
      }
    } catch (error) {
      this.a.ctx.log.warn('读取签到活动 Banner 失败：' + (error && error.message ? error.message : String(error)));
    }
    return FALLBACK_ACTIVITY_ID;
  }

  async getSignInfo(activityId) {
    const response = await this.request('/sign/member/signInfoV2', {
      method: 'POST',
      token: this.token,
      body: { activityId },
    });
    if (response.body.code !== 200) {
      throw new Error('读取签到状态失败：' + (messageOf(response.body) || `code=${response.body.code}`));
    }
    return response.body.result || {};
  }

  async sign(activityId, memberInfo) {
    return this.request('/sign/member/signV2/sign', {
      method: 'POST',
      token: this.token,
      body: {
        activityId,
        memberName: memberInfo.nickName || '',
        memberPhone: encryptPhone(memberInfo.phone),
      },
    });
  }
}

function isRegistered(memberInfo) {
  return Boolean(memberInfo && memberInfo.phone && !memberInfo.logOff);
}

function pointsOf(member) {
  const point = member && member.myPoint && member.myPoint.point;
  return typeof point === 'number' && Number.isFinite(point) ? point : null;
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const api = new TastienApi(adapter);

    let member = await api.loginAndGetMember();
    let memberInfo = member.memberInfo || {};
    if (!isRegistered(memberInfo)) {
      throw ctx.manualRequired('账号还没有完成塔斯汀注册，请先运行「注册」脚本', {
        details: { action: 'register', step: 'member' },
      });
    }

    const activityId = await api.resolveActivityId(memberInfo);
    ctx.log.info('签到活动 ID：' + activityId);
    const signInfo = await api.getSignInfo(activityId);
    const signMember = signInfo.signMemberInfo || {};
    const pointsBefore = pointsOf(member);
    if (signMember.todaySign) {
      if (pointsBefore !== null) {
        await ctx.points.sync({
          balance: pointsBefore,
          estimated: false,
          rulesText: '塔斯汀积分以小程序页面为准',
        });
      }
      return {
        ok: true,
        alreadyDone: true,
        message: '今日已签到',
        metrics: pointsBefore !== null ? { pointsAfter: pointsBefore } : undefined,
        data: {
          continuousNum: signMember.continuousNum ?? null,
          rewardName: signMember.rewardName || null,
          pointsAfter: pointsBefore,
        },
      };
    }

    const response = await api.sign(activityId, memberInfo);
    if (response.body.code !== 200) {
      const message = messageOf(response.body) || `code=${response.body.code}`;
      if (isAlreadySigned(message)) {
        const pointsAfter = pointsBefore;
        if (pointsAfter !== null) {
          await ctx.points.sync({
            balance: pointsAfter,
            estimated: false,
            rulesText: '塔斯汀积分以小程序页面为准',
          });
        }
        return {
          ok: true,
          alreadyDone: true,
          message: '今日已签到',
          data: { pointsAfter },
        };
      }
      if (/注册|手机号|绑定/.test(message)) {
        throw ctx.manualRequired('签到失败，账号可能未完成注册：' + message, {
          details: { action: 'register', step: 'sign' },
        });
      }
      throw ctx.businessError('tastien_sign_failed', '签到失败：' + message, {
        details: { status: response.body.code },
      });
    }

    const signResult = response.body.result;
    member = await api.getMember();
    memberInfo = member.memberInfo || {};
    const pointsAfter = pointsOf(member);
    if (pointsAfter !== null) {
      await ctx.points.sync({
        balance: pointsAfter,
        estimated: false,
        rulesText: '塔斯汀积分以小程序页面为准',
      });
    }

    let latestSignMember = {};
    try {
      const latest = await api.getSignInfo(activityId);
      latestSignMember = latest.signMemberInfo || {};
    } catch (error) {
      ctx.log.warn('签到后刷新状态失败：' + (error && error.message ? error.message : String(error)));
    }

    const rewardName =
      latestSignMember.rewardName ||
      (signResult && (signResult.rewardName || signResult.reward)) ||
      '';
    const message = rewardName ? `签到成功，获得${rewardName}` : '签到成功';

    return {
      ok: true,
      message,
      metrics: pointsAfter !== null ? { pointsAfter } : undefined,
      data: {
        continuousNum: latestSignMember.continuousNum ?? null,
        rewardName: rewardName || null,
        pointsAfter,
        signResult,
      },
    };
  },
};
