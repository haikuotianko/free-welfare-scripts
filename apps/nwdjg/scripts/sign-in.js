'use strict';

/**
 * 浓五的酒馆每日签到。
 *
 * 迁移自青龙脚本 nwdjg.js，改用平台 ctx：
 *   - ctx.yyb.getCode() 取 wx.login code
 *   - ctx.http 走应用白名单
 *   - ctx.cache 保存 token
 *   - ctx.points 同步积分
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxed3cf95a14b58a26';
const API_BASE = 'https://stdcrm.dtmiller.com';
const PAGE_VERSION = '255';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781 ' +
  'NetType/WIFI MiniProgramEnv/Windows WindowsWechat/WMPF XWEB/50249';

function findPromotionId(data) {
  const text = JSON.stringify((data && data.data) || '');
  const match = /signUp\?promotionId=(PI[0-9a-zA-Z]+)/.exec(text);
  return match ? match[1] : '';
}

function interpretSignResult(result) {
  const payload = result && typeof result === 'object' ? result : {};
  const message = String(payload.msg || payload.message || '').trim();

  if (String(payload.code) === '0') {
    const data = payload.data && typeof payload.data === 'object' ? payload.data : {};
    const prize = data.prize || {};
    const prizeName = prize.prizeName || prize.virtualGiftRemark || '';
    const days = data.signDays === undefined ? '?' : data.signDays;
    return {
      action: 'success',
      message: '签到成功，已签 ' + days + ' 天' + (prizeName ? '，奖励：' + prizeName : ''),
    };
  }

  if (/已签|重复/.test(message)) {
    return { action: 'duplicate', message: '今日已签到' };
  }

  return {
    action: 'failed',
    message: '签到失败（code=' + payload.code + '）' + (message ? '：' + message : ''),
  };
}

class NwdjgTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.promotionId = '';
  }

  headers(token) {
    return {
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
      'xweb_xhr': '1',
      'sec-fetch-site': 'cross-site',
      'sec-fetch-mode': 'cors',
      'sec-fetch-dest': 'empty',
      referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
      'accept-language': 'zh-CN,zh;q=0.9',
      ...(token ? { authorization: 'Bearer ' + token } : {}),
    };
  }

  request(options) {
    return this.a.requestJson({
      method: options.method || 'GET',
      baseURL: API_BASE,
      path: options.path,
      headers: this.headers(options.token),
      body: options.body,
      timeoutMs: 20000,
    });
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const result = await this.request({
      method: 'POST',
      path: '/std-weixin-mp-service/miniApp/custom/login',
      body: { code, appId: MINI_APP_ID },
    });

    if (String(result.code) !== '0' || !result.data) {
      throw new Error('登录失败：' + (result.msg || '未返回 token'));
    }

    this.token = String(result.data);
    this.a.ctx.log.info('登录成功');
  }

  async queryUser() {
    const result = await this.request({
      path: '/scrm-promotion-service/mini/wly/user/info',
      token: this.token,
    });
    if (String(result.code) !== '0') {
      this.a.ctx.log.warn('用户信息查询失败：' + (result.msg || ''));
      return null;
    }
    const member = result.data && result.data.member ? result.data.member : {};
    this.a.ctx.log.info('会员积分：' + (member.points === undefined ? '未知' : member.points));
    return typeof member.points === 'number' ? member.points : null;
  }

  async findPromotion() {
    const result = await this.request({
      method: 'POST',
      path: '/scrm-promotion-service/mini/module/config/list',
      body: {},
      token: this.token,
    });
    this.promotionId = findPromotionId(result);
    this.a.ctx.log.info(
      this.promotionId ? '签到活动：' + this.promotionId : '未找到每日签到活动入口',
    );
  }

  async sign() {
    if (!this.promotionId) {
      return { ok: false, message: '没有可用的签到活动' };
    }

    const result = await this.request({
      path:
        '/scrm-promotion-service/promotion/sign/today?promotionId=' +
        encodeURIComponent(this.promotionId),
      token: this.token,
    });

    if (String(result.code) !== '0' && /401|登录|token|失效|过期/i.test(result.msg || '')) {
      throw new Error(result.msg || 'token 失效');
    }

    const outcome = interpretSignResult(result);
    return {
      ok: outcome.action === 'success' || outcome.action === 'duplicate',
      alreadyDone: outcome.action === 'duplicate',
      message: outcome.message,
    };
  }

  async run() {
    await this.login();
    await this.findPromotion();
    const result = await this.sign();
    const points = await this.queryUser();
    return { ...result, points };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new NwdjgTask(adapter);
    const result = await task.run();

    if (typeof result.points === 'number') {
      await ctx.points.sync({
        balance: result.points,
        estimated: false,
        rulesText: '签到得积分/奖品，具体以浓五的酒馆小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: typeof result.points === 'number' ? { pointsAfter: result.points } : undefined,
      data: typeof result.points === 'number' ? { balance: result.points } : undefined,
    };
  },
  __test: { findPromotionId, interpretSignResult },
};
