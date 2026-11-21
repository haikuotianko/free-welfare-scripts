'use strict';

/**
 * 同程旅行小程序每日签到。
 *
 * 迁移自青龙脚本 tclx_lc.js，保留原接口与请求头：
 *   - 登录 POST https://wx.17u.cn/wechatappapi/wxUser/login { code, scene: 1001 }
 *       -> content.{ openId, memberId, sectoken }
 *   - 日历 POST https://wx.17u.cn/wxmpsign/sign/signCalendar { beginDate, endDate }
 *   - 状态 POST https://wx.17u.cn/wxmpsign/sign/getSignInfo {}
 *   - 签到 POST https://wx.17u.cn/wxmpsign/sign/saveSignInfo {}
 *       -> code === 200，随后再次查询 getSignInfo 复核 todaySigned
 *   - 里程 POST https://tcmobileapi.17usoft.com/mallgatewayapi/userApi/mileages/remain { osType: 2 }
 *
 * 鉴权头：TCSecTk/secToken/TC-MALL-USER-TOKEN 均为登录取到的 sectoken；
 * apmat = openId|UTC时间YYYYMMDDHHmm|随机数。
 *
 * 源脚本说明：签到后的任务中心在分包 page/AC/sign/ 内，接口无法从源码还原，
 * 因此这里只做每日签到和里程查询，不盲目补任务中心接口。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx336dcaf6a1ecf632';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) MicroMessenger/3.9.12 MiniProgramEnv/Windows WindowsWechat/WMPF';

const EP_LOGIN = 'https://wx.17u.cn/wechatappapi/wxUser/login';
const EP_SIGN_CALENDAR = 'https://wx.17u.cn/wxmpsign/sign/signCalendar';
const EP_SIGN_INFO = 'https://wx.17u.cn/wxmpsign/sign/getSignInfo';
const EP_SIGN_SAVE = 'https://wx.17u.cn/wxmpsign/sign/saveSignInfo';
const EP_MILEAGE = 'https://tcmobileapi.17usoft.com/mallgatewayapi/userApi/mileages/remain';

function short(value, max = 220) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? text.slice(0, max) + '...' : text;
}

function asObject(value) {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (error) {
      return {};
    }
  }
  return value && typeof value === 'object' ? value : {};
}

function formatDate(date = new Date()) {
  const pad = (number) => String(number).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
}

function getFiveDays() {
  const days = [];
  for (let offset = -2; offset <= 2; offset += 1) {
    const date = new Date();
    date.setDate(date.getDate() + offset);
    days.push(formatDate(date));
  }
  return days;
}

function parseBalance(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const matched = value.replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
    if (matched) {
      const number = Number(matched[0]);
      if (Number.isFinite(number)) return number;
    }
  }
  return null;
}

class TongchengTask {
  constructor(adapter) {
    this.a = adapter;
    this.openid = adapter.account.ref || '';
    this.loginInfo = {};
  }

  headers(extra = {}) {
    const sectoken = this.loginInfo.sectoken || '';
    return Object.assign(
      {
        apmat:
          (this.loginInfo.openId || this.openid) +
          '|' +
          new Date().toISOString().slice(0, 16).replace(/[-T:]/g, '') +
          '|' +
          Math.floor(Math.random() * 1000000),
        TCSecTk: sectoken,
        TCxcxVersion: '10.8.7',
        platform: 'WX_MP',
        osType: '2',
        secToken: sectoken,
        'TC-MALL-PLATFORM-CODE': 'WX_MP',
        'TC-MALL-USER-TOKEN': sectoken,
      },
      extra,
    );
  }

  async request(method, url, data, extraHeaders) {
    const headers = Object.assign(
      {
        'User-Agent': USER_AGENT,
        Accept: 'application/json, text/plain, */*',
      },
      extraHeaders || {},
    );
    const response = await this.a.request({
      method: String(method || 'POST').toUpperCase(),
      url,
      headers,
      body: data || {},
      timeoutMs: 20000,
    });
    return {
      status: response.status,
      headers: response.headers || {},
      data: response.data,
    };
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    if (!code) throw new Error('YYB 未返回微信 code');
    return this.doLogin(code);
  }

  async doLogin(code) {
    const response = await this.request(
      'POST',
      EP_LOGIN,
      { code, scene: 1001 },
      { 'content-type': 'application/json' },
    );
    const body = asObject(response.data);
    const content = asObject(body.content || body.data);
    if (response.status !== 200 || !content.openId) {
      throw new Error('登录失败 HTTP ' + response.status + '：' + short(response.data));
    }

    this.loginInfo = {
      openId: content.openId,
      encryOpenId: content.encryOpenId,
      aesOpenId: content.aesOpenId,
      unionId: content.unionId,
      aesUnionId: content.aesUnionId,
      memberId: content.memberId,
      sectoken: content.sectoken,
    };
    return 'openId=' + content.openId + ' memberId=' + (content.memberId || '');
  }

  async queryMileage() {
    const response = await this.request(
      'POST',
      EP_MILEAGE,
      { osType: 2 },
      this.headers({
        'content-type': 'application/json',
        'TC-MALL-DEPT-CODE': 'iH3PGf9ZucSMMEYi4keylA==',
        'TC-MALL-CLIENT': 'API_CLIENT',
        'TC-MALL-OS-TYPE': 'Android',
      }),
    );

    const body = asObject(response.data);
    const data = asObject(body.data);
    const remain = data.remainMileageTitle;
    if (remain === undefined) {
      return {
        ok: false,
        message: '里程查询失败：' + short(response.data, 120),
        balance: null,
      };
    }

    return {
      ok: true,
      title: String(remain),
      balance: parseBalance(remain),
      memberGrade: data.memberGrade || '未知',
      exchangeRate: data.exchangeRate === undefined || data.exchangeRate === null
        ? '未知'
        : data.exchangeRate,
    };
  }

  async sign() {
    const days = getFiveDays();
    const calendarResponse = await this.request(
      'POST',
      EP_SIGN_CALENDAR,
      { beginDate: days[0], endDate: days[4] },
      this.headers({ 'content-type': 'application/json' }),
    );
    const signInfoResponse = await this.request(
      'POST',
      EP_SIGN_INFO,
      {},
      this.headers({ 'content-type': 'application/json' }),
    );

    const info = asObject(asObject(signInfoResponse.data).data);
    const calendar = asObject(asObject(calendarResponse.data).data);
    const today = calendar.today || formatDate();
    const todayInfo =
      (Array.isArray(calendar.dateInfo) ? calendar.dateInfo : []).find(
        (item) => item && item.date === today,
      ) || {};
    const streak =
      info.periodContinuedSignDays !== undefined && info.periodContinuedSignDays !== null
        ? info.periodContinuedSignDays
        : calendar.periodContinuedSignDays !== undefined && calendar.periodContinuedSignDays !== null
          ? calendar.periodContinuedSignDays
          : '未知';

    const signMileage = todayInfo.mileage ?? info.signMileage;

    if (info.todaySigned || calendar.todaySigned || todayInfo.isSigned) {
      return {
        ok: true,
        alreadyDone: true,
        message: '今日已签到，连续=' + streak + '天 今日里程=' + (signMileage ?? '未知'),
        mileage: parseBalance(signMileage),
        streak,
      };
    }

    if (info.canSign === 0 && calendar.canSign === 0) {
      return {
        ok: false,
        alreadyDone: false,
        message: '当前不可签到(canSign=0)，请在小程序内查看活动状态',
      };
    }

    const signResponse = await this.request(
      'POST',
      EP_SIGN_SAVE,
      {},
      this.headers({ 'content-type': 'application/json' }),
    );
    const signBody = asObject(signResponse.data);
    if (signBody.code !== 200) {
      return {
        ok: false,
        alreadyDone: false,
        message: '签到失败: ' + (signBody.msg || short(signResponse.data, 160)),
      };
    }

    const afterResponse = await this.request(
      'POST',
      EP_SIGN_INFO,
      {},
      this.headers({ 'content-type': 'application/json' }),
    );
    const after = asObject(asObject(afterResponse.data).data);
    if (!after.todaySigned) {
      return {
        ok: false,
        alreadyDone: false,
        message: '签到接口返回成功但状态未更新: ' + short(signResponse.data, 160),
      };
    }

    const rewardMileage = parseBalance(signMileage);
    return {
      ok: true,
      alreadyDone: false,
      message:
        '签到成功，获得里程=' +
        (signMileage ?? '未知') +
        ' 连续=' +
        (after.periodContinuedSignDays ?? streak) +
        '天 明日里程=' +
        (after.tomorrowMileage ?? '未知') +
        '（任务中心在分包内，接口无法还原，请在小程序内手动完成）',
      mileage: rewardMileage,
      streak: after.periodContinuedSignDays ?? streak,
      tomorrowMileage: after.tomorrowMileage,
    };
  }

  async run() {
    await this.login();
    const sign = await this.sign();
    const mileage = await this.queryMileage();

    const balance = mileage.ok ? mileage.balance : null;
    const message =
      sign.message +
      (mileage.ok && mileage.balance !== null ? '；里程余额 ' + mileage.title : '');

    return Object.assign({}, sign, {
      message,
      balance,
      memberGrade: mileage.ok ? mileage.memberGrade : null,
      exchangeRate: mileage.ok ? mileage.exchangeRate : null,
      mileageQuery: mileage,
    });
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new TongchengTask(adapter);
    const result = await task.run();

    const balance = typeof result.balance === 'number' ? result.balance : null;
    if (balance !== null) {
      await ctx.points.sync({
        balance,
        estimated: false,
        rulesText: '同程旅行每日签到获得里程，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: {
        ...(balance === null ? {} : { pointsAfter: balance }),
        ...(!result.alreadyDone && typeof result.mileage === 'number'
          ? { earned: result.mileage }
          : {}),
      },
      data: {
        balance,
        memberGrade: result.memberGrade,
        exchangeRate: result.exchangeRate,
        streak: result.streak,
        tomorrowMileage: result.tomorrowMileage,
      },
    };
  },
  TongchengTask,
  __test: { parseBalance, formatDate, getFiveDays },
};
