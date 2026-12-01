'use strict';

/**
 * 未来荟（wx020209beec4251e0）每日签到。
 *
 * 新包接口（https://wlhmobile.crland.com.cn）：
 *   - POST /member/client/wechat/visitor/check { code } -> token / openId / memberUuid
 *   - POST /member/client/detail { memberUuid, projectUuid } -> 会员资料、积分
 *   - POST /marketing/client/task/active-list { projectUuid } -> 每日签到任务
 *   - POST /marketing/client/task/sign-in/record { projectUuid } -> 签到状态
 *   - POST /marketing/client/task/daily/sign-in { projectUuid } -> 签到
 *
 * 请求头：appId、Authorization: Wechat <token>、projectUuid、memberUuid。
 * 当前商户在 sign-in/record 明确返回“签到任务系统下线优化升级中，签到功能暂时关闭”，
 * 脚本会原样上报该状态，不伪造签到成功。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx020209beec4251e0';
const API_BASE = 'https://wlhmobile.crland.com.cn';
const DEFAULT_PROJECT_UUID = '3a59e62a07f811f1bec0aeefcf2e061a';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) ' +
  'NetType/WIFI MiniProgramEnv/Windows WindowsWechat/WMPF';

const EP_VISITOR = '/member/client/wechat/visitor/check';
const EP_DETAIL = '/member/client/detail';
const EP_ACTIVE_LIST = '/marketing/client/task/active-list';
const EP_SIGN_RECORD = '/marketing/client/task/sign-in/record';
const EP_SIGN = '/marketing/client/task/daily/sign-in';

class ApiError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'ApiError';
    this.details = details || {};
  }
}

class NotRegisteredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NotRegisteredError';
  }
}

function short(value, max = 300) {
  const text = typeof value === 'string' ? value : JSON.stringify(value || {});
  return text.length > max ? text.slice(0, max) + '...' : text;
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function isClosed(message) {
  return /签到任务系统下线|签到功能暂时关闭|签到.*(?:下线|关闭)|暂时关闭/.test(
    String(message || ''),
  );
}

function isAlreadySigned(message) {
  return /已签|已经签|重复|今日.*签|今天.*签|签过/.test(String(message || ''));
}

function decodeJwt(token) {
  try {
    const payload = String(token || '').split('.')[1];
    if (!payload) return null;
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

class SzgcTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.memberUuid = '';
    this.openId = '';
    this.projectUuid = String(
      (adapter.ctx.config && adapter.ctx.config.projectUuid) || DEFAULT_PROJECT_UUID,
    );
  }

  headers() {
    return {
      'User-Agent': USER_AGENT,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/plain, */*',
      appId: MINI_APP_ID,
      projectUuid: this.projectUuid,
      memberUuid: this.memberUuid || '',
      ...(this.token ? { Authorization: 'Wechat ' + this.token } : {}),
      Referer: `https://servicewechat.com/${MINI_APP_ID}/0/page-frame.html`,
    };
  }

  async post(apiPath, body) {
    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        url: API_BASE + apiPath,
        headers: this.headers(),
        body: body || {},
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError(`${apiPath} 请求失败：${error.message || error}`, {
        path: apiPath,
        cause: String(error && error.code),
      });
    }

    let data = response.data;
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data);
      } catch {
        throw new ApiError(`${apiPath} 返回非 JSON：${short(data)}`, {
          path: apiPath,
          status: response.status,
        });
      }
    }
    if (!data || typeof data !== 'object') {
      throw new ApiError(`${apiPath} 返回空结果`, {
        path: apiPath,
        status: response.status,
      });
    }
    return data;
  }

  async visitorLogin() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const res = await this.post(EP_VISITOR, { code });
    if (Number(res.code) !== 200 || !res.result) {
      throw new ApiError('微信访客登录失败：' + short(res), { step: 'visitorCheck' });
    }
    this.token = String(res.result.token || '');
    this.openId = String(res.result.openId || '');
    this.memberUuid = String(res.result.memberUuid || '');
    if (!this.token) {
      throw new ApiError('微信访客登录未返回 token', { step: 'visitorCheck' });
    }
    if (this.memberUuid) {
      this.a.ctx.log.info('登录成功（会员）');
    } else {
      this.a.ctx.log.info('登录成功（访客）');
    }
  }

  async detail() {
    if (!this.memberUuid) return null;
    const res = await this.post(EP_DETAIL, {
      memberUuid: this.memberUuid,
      projectUuid: this.projectUuid,
    });
    if (Number(res.code) === 200 && res.result) {
      if (res.result.projectUuid) this.projectUuid = String(res.result.projectUuid);
      return res.result;
    }
    if (/会员不存在|会员参数为空/.test(String(res.text || res.message || ''))) return null;
    throw new ApiError('查询会员资料失败：' + short(res), { step: 'detail' });
  }

  async activeTasks() {
    const res = await this.post(EP_ACTIVE_LIST, { projectUuid: this.projectUuid });
    if (Number(res.code) === 200) {
      return Array.isArray(res.result) ? res.result : [];
    }
    throw new ApiError('查询签到任务失败：' + short(res), { step: 'activeList' });
  }

  async signRecord() {
    const res = await this.post(EP_SIGN_RECORD, { projectUuid: this.projectUuid });
    if (Number(res.code) === 200) {
      return { ok: true, result: res.result };
    }
    const message = String(res.text || res.message || '');
    if (isClosed(message)) {
      return { ok: false, closed: true, message };
    }
    throw new ApiError('查询签到状态失败：' + short(res), { step: 'signRecord' });
  }

  async sign() {
    const res = await this.post(EP_SIGN, { projectUuid: this.projectUuid });
    if (Number(res.code) === 200) {
      return { ok: true, alreadyDone: false, message: '签到成功' };
    }
    const message = String(res.text || res.message || '');
    if (isClosed(message)) {
      return { ok: false, closed: true, message };
    }
    if (isAlreadySigned(message)) {
      return { ok: true, alreadyDone: true, message: '今天已经签到过了' };
    }
    return {
      ok: false,
      alreadyDone: false,
      message: '签到失败：' + (message || short(res)),
      details: { code: res.code, message },
    };
  }

  async run() {
    await this.visitorLogin();
    const before = await this.detail();
    if (!this.memberUuid || !before) {
      throw new NotRegisteredError('当前微信账号还不是未来荟会员');
    }

    const record = await this.signRecord();
    if (record.closed) {
      return {
        ok: false,
        alreadyDone: false,
        message: record.message,
        details: { action: 'merchant_sign_closed' },
        points: numeric(before.availablePoints ?? before.points),
        days: null,
      };
    }

    const tasks = await this.activeTasks();
    const signTask = tasks.find((item) => item && item.taskType === 'DAILY_SIGN_IN');
    let result;
    if (signTask && signTask.isCompleted === true) {
      result = { ok: true, alreadyDone: true, message: '今天已经签到过了' };
    } else {
      result = await this.sign();
    }

    const after = await this.detail();
    const points = numeric(
      (after && (after.availablePoints ?? after.points)) ??
        before.availablePoints ??
        before.points,
    );
    return { ...result, points, days: null };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new SzgcTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof NotRegisteredError) {
        throw ctx.manualRequired(
          '当前微信账号还不是未来荟会员，请先执行注册脚本：' + (error.message || ''),
          { details: { action: 'register' } },
        );
      }
      throw error;
    }

    if (typeof result.points === 'number') {
      await ctx.points.sync({
        balance: result.points,
        estimated: false,
        rulesText: '未来荟每日签到积分，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics:
        typeof result.points === 'number'
          ? { pointsAfter: result.points }
          : undefined,
      details: result.details,
      data: {
        balance: typeof result.points === 'number' ? result.points : null,
        projectUuid: task.projectUuid,
        days: result.days,
      },
    };
  },
  SzgcTask,
  __test: { numeric, isClosed, isAlreadySigned, decodeJwt },
};
