'use strict';

/**
 * 优点云创小程序每日签到 + 看广告视频任务 + 信息查询。
 *
 * 迁移自青龙脚本 ydyc.js：
 *   - POST /api/index.php?ackey=GZYTAPPLET  WxLogin             code 换 3rdSession
 *   - POST /api/index.php?ackey=GZYTAPPLET  userInfoData        用户信息/积分余额
 *   - POST /api/index.php?ackey=GZYTAPPLET  getIntegralInfo2    任务进度（每日签到/看广告视频）
 *   - POST /api/index.php?ackey=GZYTAPPLET  getIntegralInfo     签到档位信息
 *   - POST /api/index.php?ackey=GZYTAPPLET  userQiandao         每日签到
 *   - POST /api/index.php?ackey=GZYTAPPLET  IntegralGiveReward  看广告视频奖励
 *
 * 外层统一 { Status, Data }：Status 为真表示成功，否则错误信息在 Data。
 * 登录态放在请求头 3rdSession（WxLogin 返回的 r3dkey）。
 * 原脚本没有注册流程：登录文案命中未注册/绑定手机号时转人工注册。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx96eb3beaea480465';
const BASE_URL = 'https://youdianyunchuan.weimbo.com';
const API_PATH = '/api/index.php';
const ACKEY = 'GZYTAPPLET';
const PAGE_VERSION = '1';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'MicroMessenger/3.9.12 MiniProgramEnv/Windows WindowsWechat/WMPF';

/** 业务或网络错误。 */
class ApiError extends Error {
  constructor(message, code, status, details) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

/** 账号未注册/未绑定，原脚本没有自动注册流程。 */
class RegisterRequiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RegisterRequiredError';
  }
}

/** 安全转对象。 */
function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/** 截断日志/错误里的响应内容，并遮蔽 session。 */
function short(value, limit = 500) {
  if (value === undefined || value === null) return '';
  let text = '';
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch (error) {
    text = String(value || '');
  }
  if (!text) return '';
  text = text.replace(
    /"(r3dkey|3rdSession|token|session|authorization)"\s*:\s*"[^"]*"/gi,
    '"$1":"***"',
  );
  return text.length > limit ? text.slice(0, limit) + '...' : text;
}

/** 取数字，失败返回 null。 */
function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** 原脚本从任务标题里解析 (done/total)。 */
function parseProgress(title) {
  const match = String(title || '').match(/\((\d+)\s*\/\s*(\d+)\)/);
  if (!match) return null;
  return { done: Number(match[1]), total: Number(match[2]) };
}

/** 原脚本按标题关键字查找 adv_arr 任务。 */
function findTask(info, keyword) {
  const list = Array.isArray(asObject(info).adv_arr) ? info.adv_arr : [];
  return list.find((item) => String((item && item.title) || '').includes(keyword)) || null;
}

/** 兼容平台按 JSON 解析失败、只留下 text 的情况。 */
function parseBody(response) {
  const data = response && response.data;
  if (data && typeof data === 'object') return data;
  const text = String((response && (response.data ?? response.text)) || '').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch (error) {
    return { raw: text.slice(0, 300) };
  }
}

/** 原脚本的未注册/未绑定判定（只用于登录失败文案）。 */
function needsRegister(message) {
  return /未注册|请先注册|注册会员|绑定手机号|未绑定|未激活/.test(String(message || ''));
}

class YouDianYunChuangTask {
  constructor(adapter) {
    this.a = adapter;
    this.session = '';
    this.openid = '';
  }

  headers() {
    return {
      'User-Agent': USER_AGENT,
      Accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/json',
      Referer:
        'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
      '3rdSession': this.session || '',
    };
  }

  async api(data = {}) {
    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        baseURL: BASE_URL,
        path: API_PATH,
        query: { ackey: ACKEY },
        headers: this.headers(),
        body: data,
        timeoutMs: 25000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }
    if (response.status !== 200) {
      throw new ApiError(
        (data.action || '接口') + ' HTTP ' + response.status + '：' + short(parseBody(response)),
        undefined,
        response.status,
      );
    }
    return parseBody(response);
  }

  async call(data = {}) {
    const result = await this.api(data);
    if (!result || !result.Status) {
      const detail = result && result.Data !== undefined ? result.Data : result;
      throw new ApiError(
        (data.action || '接口') + ' 失败：' + short(detail),
        undefined,
        200,
        detail,
      );
    }
    return result.Data;
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    let data;
    try {
      data = asObject(await this.call({ action: 'WxLogin', code }));
    } catch (error) {
      if (needsRegister(error.message)) throw new RegisterRequiredError(error.message);
      throw error;
    }
    this.session = String(data.r3dkey || '');
    this.openid = String(data.openid || '');
    if (!this.session) {
      throw new ApiError('登录响应缺少 r3dkey：' + short(data));
    }
    this.a.ctx.log.info('登录成功');
  }

  async queryUser() {
    const data = asObject(await this.call({ action: 'userInfoData' }));
    const user = asObject(data.user);
    const money = asObject(data.u_money);
    const jifen = numeric(money.jifen);
    this.a.ctx.log.info(
      '用户信息：' +
        (user.id || '') +
        ' ' +
        (user.name || '') +
        '，积分：' +
        (money.jifen ?? 0) +
        '，金币：' +
        (money.jinbi ?? 0) +
        '，红包：' +
        (money.hongbao ?? 0) +
        '，佣金：' +
        (money.yongjin ?? 0) +
        '，优惠券：' +
        (money.yhquan ?? 0),
    );
    return { user, money, jifen };
  }

  async querySignInfo() {
    const data = asObject(await this.call({ action: 'getIntegralInfo', type: 'sign' }));
    const signArr = Array.isArray(data.sign_arr) ? data.sign_arr : [];
    const signTask = signArr
      .map((item) => (item && item.status === '1' ? '已签' : '未签') + ':' + (item && item.score))
      .join(', ');
    this.a.ctx.log.info(
      '签到信息：积分=' +
        (data.user_jf ?? 0) +
        '，' +
        (data.qiands || '') +
        (signTask ? '，签到档位：' + signTask : ''),
    );
    return data;
  }

  async queryIntegralInfo(type = '') {
    const data = asObject(await this.call({ action: 'getIntegralInfo2', type }));
    const signTask = findTask(data, '每日签到');
    const adTask = findTask(data, '看广告视频');
    this.a.ctx.log.info(
      '任务进度：积分=' +
        (data.user_jf ?? 0) +
        '，' +
        ((signTask && signTask.title) || '每日签到 -') +
        '，' +
        ((adTask && adTask.title) || '看广告视频 -'),
    );
    return data;
  }

  async doSignOnce() {
    const result = await this.api({ action: 'userQiandao' });
    if (result && result.Status) {
      const data = asObject(result.Data);
      return {
        ok: true,
        alreadyDone: false,
        message:
          '签到成功，获得 ' +
          (data.add_jf ?? '-') +
          ' 积分，当前积分 ' +
          (data.user_jf ?? '-'),
        data,
      };
    }
    const detail = result && result.Data !== undefined ? result.Data : result;
    const text = short(detail);
    if (/已签|签到过|重复|已完成|今日|今天|次数/.test(text)) {
      return {
        ok: true,
        alreadyDone: true,
        message: '今日已签到：' + text,
        data: detail,
      };
    }
    return {
      ok: false,
      errorCode: 'sign_failed',
      message: '签到失败：' + text,
      details: detail,
    };
  }

  async doAdRewardOnce() {
    const result = await this.api({ action: 'IntegralGiveReward' });
    if (result && result.Status) {
      this.a.ctx.log.info('广告视频结果：' + short(result.Data));
      return true;
    }
    this.a.ctx.log.warn('广告视频结果：' + short((result && result.Data) || result));
    return false;
  }

  async runSign() {
    const info = await this.queryIntegralInfo('');
    const task = findTask(info, '每日签到');
    const progress = parseProgress(task && task.title);
    if (progress && progress.done >= progress.total) {
      return { ok: true, alreadyDone: true, message: '签到任务今日次数已完成' };
    }

    await this.querySignInfo();
    return this.doSignOnce();
  }

  /** 看广告视频是附带任务，失败只记录日志，不改变签到结果。 */
  async runAdRewards() {
    try {
      for (let i = 0; i < 3; i++) {
        const info = await this.queryIntegralInfo(i === 0 ? '' : 'jifen');
        const task = findTask(info, '看广告视频');
        const progress = parseProgress(task && task.title);
        if (progress && progress.done >= progress.total) {
          this.a.ctx.log.info('广告视频任务：今日次数已完成');
          return;
        }
        const ok = await this.doAdRewardOnce();
        if (!ok) return;
        await this.a.sleep(1000 + Math.floor(Math.random() * 1000));
      }
    } catch (error) {
      this.a.ctx.log.warn('看广告视频任务失败，忽略：' + (error.message || error));
    }
  }

  async run() {
    await this.login();
    const user = await this.queryUser();
    const sign = await this.runSign();
    await this.runAdRewards();

    // 信息查询是辅助步骤，失败不影响签到结果。
    try {
      await this.queryIntegralInfo('jifen');
    } catch (error) {
      this.a.ctx.log.warn('签到后任务信息查询失败，忽略：' + (error.message || error));
    }
    let latest = user;
    try {
      latest = await this.queryUser();
    } catch (error) {
      this.a.ctx.log.warn('签到后用户信息查询失败，使用签到前余额：' + (error.message || error));
    }

    return {
      ...sign,
      jifen: latest.jifen,
      money: latest.money,
      user: { id: latest.user.id ?? null, name: latest.user.name ?? null },
    };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new YouDianYunChuangTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired(
          '优点云创账号未注册/未绑定：' +
            error.message +
            '。请先在小程序内登录并完成注册/绑定后重试',
          { details: { action: 'register', step: 'WxLogin' } },
        );
      }
      throw error;
    }

    const balance = numeric(result.jifen);
    if (balance !== null) {
      await ctx.points.sync({
        balance,
        estimated: false,
        rulesText: '优点云创积分余额来自 userInfoData 的 u_money.jifen，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      errorCode: result.errorCode,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: balance === null ? undefined : { pointsAfter: balance },
      data: {
        balance,
        user: result.user,
        money: result.money,
      },
      details: result.ok ? undefined : result.details,
    };
  },
  YouDianYunChuangTask,
  __test: { parseProgress, findTask, numeric, short, needsRegister },
};
