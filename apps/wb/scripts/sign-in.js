'use strict';

/**
 * 花生帮粉丝俱乐部小程序签到与浏览任务。
 *
 * 迁移自青龙脚本 wb.js：
 *   - miniapp-login 用微信 code 换 openid/serviceSign
 *   - customer-login/wechat-openid 换 token
 *   - X-Request-Sign：参数排序拼值 -> base64 -> md5(base64(method + path + paramSign + ts))
 *   - 签到 justSign + sign-callback，浏览任务 set-task-ok + task-complete
 *   - 业务成功码 code=200
 *
 * AppID 沿用青龙脚本与登录请求 authorizerAppid / Referer 中的 wx841a8e9e6972a9a6。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx841a8e9e6972a9a6';
const API_BASE = 'https://restapi.supercarrier8.com';
const ENTERPRISE_NO = '131932658387';
const PAGE_VERSION = '102';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) MicroMessenger/3.9.12 MiniProgramEnv/Windows WindowsWechat/WMPF';

const TARGET_TASKS = {
  i_0002: '浏览微信推文',
  i_0003: '观看视频',
  i_0006: '浏览四格漫画',
};

/** 业务或网络错误。 */
class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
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

/** 沿用青龙脚本的 token 失效判断。 */
function isTokenError(message) {
  return /2032401|token|登录|授权|invalid|expire|过期|401|403/i.test(String(message || ''));
}

/** 判断是否为未注册/需要人工注册的提示。 */
function isRegisterMessage(message) {
  return /未注册|注册|不存在|未开通|not\s*registered|register/i.test(String(message || ''));
}

/** 取数字，失败返回 null。 */
function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** 小程序签到月份，按平台时间计算 YYYY-MM。 */
function formatMonth(now) {
  const date = now instanceof Date ? now : new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

/**
 * 复刻青龙脚本的签名：
 *   1. 参数 key 升序，跳过空值，非字符串 JSON.stringify；
 *   2. valueText 做 base64 得到 paramSign；
 *   3. md5(base64(`${METHOD}${apiPath}${paramSign}${timestamp}`))。
 */
function getSign(crypto, method, apiPath, params, timestamp) {
  let valueText = '';
  const keys = Object.keys(params || {}).sort();
  for (const key of keys) {
    let value = params[key];
    if (value === '' || value === null || value === undefined) continue;
    if (typeof value !== 'string') {
      if (Object.prototype.toString.call(value) === '[object Object]') {
        Object.keys(value).forEach((itemKey) => {
          if (value[itemKey] === null) delete value[itemKey];
        });
      }
      value = JSON.stringify(value);
    }
    valueText += value;
  }
  const paramSign = crypto.base64Encode(valueText);
  return crypto.md5(crypto.base64Encode(`${method.toUpperCase()}${apiPath}${paramSign}${timestamp}`));
}

class WbTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.appOpenid = '';
    this.userId = '';
    this.userType = 0;
    this.currentJf = 0;
  }

  headers(method, apiPath, payload) {
    const timestamp = String(Date.now());
    return {
      'User-Agent': USER_AGENT,
      Referer: `https://servicewechat.com/${MINI_APP_ID}/${PAGE_VERSION}/page-frame.html`,
      Accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/json',
      'X-Request-Lang': 'zh-CN',
      Authorization: this.token || '',
      'x-request-ts': timestamp,
      'x-request-sign': getSign(
        this.a.ctx.crypto,
        method,
        `/${apiPath}`,
        payload,
        timestamp,
      ),
    };
  }

  async request(apiPath, data = {}, method = 'GET', options = {}) {
    const payload = options.enterpriseNo ? { ...data } : { enterpriseNo: ENTERPRISE_NO, ...data };
    const normalizedMethod = String(method || 'GET').toUpperCase();
    const headers = this.headers(normalizedMethod, apiPath, payload);

    let response;
    try {
      response = await this.a.request({
        method: normalizedMethod,
        url: `${API_BASE}/${apiPath}`,
        headers,
        query: normalizedMethod === 'GET' ? payload : undefined,
        body: normalizedMethod === 'GET' ? undefined : payload,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    const result = response.data || {};
    if (response.status !== 200) {
      const error = new ApiError(
        'HTTP ' + response.status + '：' + JSON.stringify(result).slice(0, 200),
        result && result.code,
        response.status,
      );
      if (isTokenError(error.message)) throw new SessionExpiredError(error.message);
      throw error;
    }
    if (!options.allowAnyCode && Number(result.code) !== 200) {
      const error = new ApiError(
        result.message || result.msg || JSON.stringify(result).slice(0, 200),
        result.code,
        response.status,
      );
      if (isTokenError(error.message)) throw new SessionExpiredError(error.message);
      throw error;
    }
    return result;
  }

  applyToken(data = {}) {
    this.token = data.token || data.Token || '';
    this.appOpenid = data.appOpenid || data.openid || data.OpenId || '';
    this.userId = data.userId || data.UserId || data.id || '';
    this.userType = data.userType || data.UserType || 0;
    this.currentJf = data.currentJf || data.CurrentJf || 0;
  }

  async loadCachedToken() {
    const cached = await this.a.cacheGet('auth', null);
    if (cached && cached.token) {
      this.applyToken(cached);
      return true;
    }
    return false;
  }

  async saveToken() {
    if (!this.token) return;
    await this.a.cacheSet(
      'auth',
      {
        token: this.token,
        appOpenid: this.appOpenid,
        userId: this.userId,
        userType: this.userType,
        currentJf: this.currentJf,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearToken() {
    this.token = '';
    this.appOpenid = '';
    this.userId = '';
    this.userType = 0;
    await this.a.cacheDelete('auth');
  }

  async getLoginCode() {
    try {
      const code = await this.a.getCode({ appId: MINI_APP_ID });
      if (!code) throw new Error('YYB 未返回 code');
      return code;
    } catch (error) {
      throw new Error('YYB 取码失败：' + (error.message || error));
    }
  }

  async login() {
    const code = await this.getLoginCode();
    const wxLogin = await this.request(
      'marketing/v1/wechat-user-auth/miniapp-login',
      {
        authorizerAppid: MINI_APP_ID,
        jsCode: code,
      },
      'GET',
    );
    const wxData = wxLogin.data || {};
    const openid = wxData.openid || '';
    if (!openid) {
      throw this.a.ctx.manualRequired(
        '花生帮登录未返回 openid，请先在花生帮粉丝俱乐部小程序完成注册/登录',
        { details: { action: 'register' } },
      );
    }

    const login = await this.request(
      'marketing/v1/customer-login/wechat-openid',
      {
        serviceSign: wxData.serviceSign,
        openid,
        appId: MINI_APP_ID,
        appType: 2,
      },
      'POST',
    );
    const loginData = login.data || {};
    this.applyToken({
      token: loginData.token,
      appOpenid: openid,
      userId: loginData.id,
      userType: loginData.userType,
    });
    if (!this.token) {
      const detail = login.message || loginData.message || JSON.stringify(login).slice(0, 200);
      throw this.a.ctx.manualRequired(
        '花生帮登录未返回 token，请先在小程序完成会员注册：' + detail,
        { details: { action: 'register' } },
      );
    }
    await this.saveToken();
    this.a.ctx.log.info('登录成功');
  }

  async getUser(silent = false) {
    const result = await this.request(
      'marketing/shyx/marketing/v1/cus/get-user-info',
      { openId: this.appOpenid },
      'GET',
    );
    const user = result.data || {};
    this.userId = user.id || this.userId;
    this.currentJf = user.currentJf ?? this.currentJf;
    await this.saveToken();
    if (!silent) {
      this.a.ctx.log.info(
        '用户：' + (user.nickname || this.userId || '未知') + '，能量：' + (this.currentJf ?? 0),
      );
    }
    return user;
  }

  async signIn() {
    const monthInfo = await this.request(
      'marketing/cusSign/v1/getUserSignInfo',
      { signMonth: formatMonth(this.a.ctx.time.now()) },
      'GET',
    );
    const signList = Array.from(new Set((monthInfo.data && monthInfo.data.signDateList) || []));
    this.a.ctx.log.info(
      '签到记录：本月' +
        signList.length +
        '天，连续' +
        ((monthInfo.data && monthInfo.data.continuousSignDays) || 0) +
        '天',
    );

    const justSign = await this.request(
      'marketing/sign/woBeiCus/v1/justSign',
      {},
      'POST',
      { allowAnyCode: true },
    );
    if (Number(justSign.code) !== 200 && /已签|签到/.test(String(justSign.message || ''))) {
      this.a.ctx.log.info('今日已签到');
      return { alreadyDone: true, message: '今日已签到' };
    }
    if (Number(justSign.code) !== 200) {
      throw new ApiError(
        justSign.message || justSign.msg || JSON.stringify(justSign).slice(0, 200),
        justSign.code,
        200,
      );
    }
    if (justSign.data === 0 || justSign.data === '0') {
      this.a.ctx.log.info('今日已签到');
      return { alreadyDone: true, message: '今日已签到' };
    }

    let warning = '';
    let gained = null;
    const callback = await this.request(
      'marketing/v1/client-sign/sign-callback',
      { userId: this.userId },
      'GET',
      { allowAnyCode: true },
    );
    if (Number(callback.code) === 200) {
      const rewards = Array.isArray(callback.data) ? callback.data : [];
      const energy = rewards.find(
        (item) => String(item.rewardType) === '1' || String(item.rewardType) === '2',
      );
      gained = energy ? numeric(energy.rewardValue) : numeric(justSign.data);
    } else {
      warning = '签到回调失败：' + (callback.message || callback.code);
      this.a.ctx.log.warn(warning);
    }

    const message =
      '签到成功' + (gained === null ? '' : '，获得 ' + gained + ' 能量') + (warning ? '（' + warning + '）' : '');
    this.a.ctx.log.info(message);
    return { alreadyDone: false, message, gained, warning };
  }

  async getTaskList() {
    const result = await this.request(
      'marketing/sign/marketing/v1/cus/get-user-task-list',
      { UserID: this.userId, UserType: this.userType },
      'GET',
    );
    return Array.isArray(result.data) ? result.data : [];
  }

  async setTaskOk(task) {
    return this.request(
      'marketing/sign/marketing/v1/cus/set-task-ok',
      { taskId: task.id, userId: this.userId, mode: '1' },
      'POST',
      { allowAnyCode: true },
    );
  }

  async completeTask(task) {
    return this.request(
      'marketing/sign/marketing/v1/cus/task-complete',
      { taskId: task.id, userId: this.userId },
      'POST',
      { allowAnyCode: true },
    );
  }

  async doTargetTasks() {
    const taskList = await this.getTaskList();
    const tasks = taskList.filter((task) => TARGET_TASKS[task.indexNo]);
    if (!tasks.length) {
      this.a.ctx.log.info('未找到目标任务');
      return { items: [], failed: null };
    }

    const items = [];
    for (const task of tasks) {
      const taskName = task.taskName || TARGET_TASKS[task.indexNo];
      const item = {
        indexNo: task.indexNo,
        name: taskName,
        status: String(task.status),
        ok: false,
        alreadyDone: false,
        message: '',
      };
      try {
        if (String(task.status) === '2') {
          item.ok = true;
          item.alreadyDone = true;
          item.message = '已完成';
          this.a.ctx.log.info(taskName + ': 已完成');
          items.push(item);
          continue;
        }

        if (String(task.status) === '0') {
          const ok = await this.setTaskOk(task);
          if (Number(ok.code) !== 200) {
            item.message = '标记完成失败 ' + (ok.message || ok.code);
            this.a.ctx.log.warn(taskName + ': ' + item.message);
            items.push(item);
            continue;
          }
        }

        const complete = await this.completeTask(task);
        if (Number(complete.code) === 200) {
          item.ok = true;
          item.message = '领取成功 +' + (task.awardsValue || '未知') + '能量';
        } else if (Number(complete.code) === 21210108) {
          item.ok = true;
          item.alreadyDone = true;
          item.message = '奖励已领取';
        } else {
          item.message = '领取失败 ' + (complete.message || complete.code);
        }
        this.a.ctx.log.info(taskName + ': ' + item.message);
      } catch (error) {
        if (error instanceof SessionExpiredError || isTokenError(error.message)) throw error;
        item.message = error.message || String(error);
        this.a.ctx.log.warn(taskName + ' 失败：' + item.message);
      }
      items.push(item);
    }
    return { items, failed: null };
  }

  async execute() {
    const before = await this.getUser();
    const sign = await this.signIn();

    let tasks = { items: [], failed: null };
    try {
      tasks = await this.doTargetTasks();
    } catch (error) {
      if (error instanceof SessionExpiredError || isTokenError(error.message)) throw error;
      tasks = { items: [], failed: error.message || String(error) };
      this.a.ctx.log.warn('任务中心失败：' + tasks.failed);
    }

    let after = before;
    try {
      after = await this.getUser(true);
    } catch (error) {
      if (error instanceof SessionExpiredError || isTokenError(error.message)) throw error;
      this.a.ctx.log.warn('签到后查询用户失败：' + (error.message || error));
    }

    const balance = numeric(after && after.currentJf);
    let message = sign.message;
    if (tasks.failed) message += '；任务中心失败：' + tasks.failed;
    const doneCount = tasks.items.filter((item) => item.ok && !item.alreadyDone).length;
    const skippedCount = tasks.items.filter((item) => item.alreadyDone).length;
    if (doneCount > 0) message += '；浏览任务完成 ' + doneCount + ' 个';
    if (skippedCount > 0) message += '；' + skippedCount + ' 个任务此前已完成';

    return {
      ok: true,
      alreadyDone: sign.alreadyDone,
      message,
      data: {
        balance,
        nickname: (after && (after.nickname || after.nickName)) || '',
        sign,
        tasks,
      },
    };
  }

  async run() {
    const cached = await this.loadCachedToken();
    if (cached) {
      this.a.ctx.log.info('使用缓存 token');
      try {
        await this.getUser(true);
      } catch (error) {
        if (!(error instanceof SessionExpiredError) && !isTokenError(error.message)) throw error;
        this.a.ctx.log.info('缓存 token 失效，重新登录');
        await this.clearToken();
      }
    }

    if (!this.token) await this.login();

    let retried = false;
    for (;;) {
      try {
        return await this.execute();
      } catch (error) {
        if (retried || (!(error instanceof SessionExpiredError) && !isTokenError(error.message))) {
          throw error;
        }
        retried = true;
        this.a.ctx.log.info('登录态失效，重新登录后重试一次');
        await this.clearToken();
        await this.login();
      }
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new WbTask(adapter);
    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('花生帮登录态失效：' + (error.message || 'token 已过期'));
      }
      if (error && error.name === 'ScriptError') throw error;
      if (isRegisterMessage(error && error.message)) {
        throw ctx.manualRequired(error.message, { details: { action: 'register' } });
      }
      throw error;
    }

    const balance =
      result.data && typeof result.data.balance === 'number' ? result.data.balance : null;
    if (balance !== null) {
      await ctx.points.sync({
        balance,
        estimated: false,
        rulesText: '花生帮每日签到和浏览任务获得能量，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: balance === null ? undefined : { pointsAfter: balance },
      data: result.data,
    };
  },
  WbTask,
  __test: { getSign, isTokenError, isRegisterMessage, numeric, formatMonth },
};
