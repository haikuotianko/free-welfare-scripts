'use strict';

/**
 * 盈客宝电玩（青龙 ykb_all 的 wxf133aa0a4f191ffc / 爱游乐东方门店）。
 *
 * 迁移自青龙脚本 ykb_all.js：
 *   - 微信 code 登录：/ykb_huiyuan/api/v3/MembeGameLogin/appletLogin，失败回退 /ykbmini/api/v1/HomeAny/appletLogin
 *   - 会员信息 / 储值资产 / 会员签到
 *   - 会员签到不可用时回退签到/每日任务
 *   - 响应兼容 { ResponseStatus: { ErrorCode, Message }, Data } 和 { code, Data/data }
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const DEFAULT_APP = {
  appId: 'wxf133aa0a4f191ffc',
  name: '爱游乐东方',
  apiBase: 'https://pw.gzych.vip',
  templateVersion: 'game_2.32.0',
  wechatVersion: '3.9.12',
  mobilePlatform: 'windows',
};

const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'MicroMessenger/3.9.12 MiniProgramEnv/Windows WindowsWechat/WMPF';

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
function isAuthError(error) {
  const message = String((error && error.message) || error || '');
  return /token|登录|授权|非法请求|1500000004/i.test(message);
}

function isSessionError(error) {
  return error instanceof SessionExpiredError || isAuthError(error);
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

function maskPhone(phone = '') {
  return String(phone).replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');
}

/** 青龙脚本的签到查询时间窗口：本月首日前 15 天到次月首日后 15 天。 */
function monthRange(now) {
  const date = now instanceof Date ? now : new Date(now || Date.now());
  const firstDay = new Date(date.getFullYear(), date.getMonth(), 1).getTime();
  const nextMonth = new Date(date.getFullYear(), date.getMonth() + 1, 1).getTime();
  return {
    BeginDate: firstDay - 15 * 24 * 60 * 60 * 1000,
    EndDate: nextMonth - 1000 + 15 * 24 * 60 * 60 * 1000,
  };
}

function normalizeStatus(status = '') {
  const map = {
    Completed: 'Complete',
    Failed: 'Fail',
    Going: 'Going',
    Complete: 'Complete',
    Fail: 'Fail',
  };
  return map[status] || status;
}

function rewardText(rewards = []) {
  if (!Array.isArray(rewards) || rewards.length === 0) return '';
  return rewards
    .map((item) => {
      const num = item.Num ?? item.Amount ?? '';
      const name = item.RewardName || item.Name || item.RewardAlias || item.RewardType || '';
      return `${num}${name}`.trim();
    })
    .filter(Boolean)
    .join('、');
}

function firstValue(source = {}, keys = []) {
  for (const key of keys) {
    const value = source && source[key];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return 0;
}

/** 和 firstValue 相同，但字段缺失返回 null，避免用 0 覆盖会员信息里的余额。 */
function firstValueOrNull(source = {}, keys = []) {
  for (const key of keys) {
    const value = source && source[key];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return null;
}

class YkbTask {
  constructor(adapter) {
    this.a = adapter;
    this.app = YkbTask.resolveApp(adapter);
    this.token = '';
    this.openId = '';
    this.mallCode = '';
    this.h5Prefix = '';
    this.customerName = '';
  }

  static resolveApp(adapter) {
    const env = adapter.ctx.env;
    return {
      ...DEFAULT_APP,
      apiBase: env.get('YKB_API_BASE') || DEFAULT_APP.apiBase,
      templateVersion: env.get('YKB_TEMPLATE_VERSION') || DEFAULT_APP.templateVersion,
      wechatVersion: env.get('YKB_WECHAT_VERSION') || DEFAULT_APP.wechatVersion,
      mobilePlatform: env.get('YKB_MOBILE_PLATFORM') || DEFAULT_APP.mobilePlatform,
    };
  }

  headers() {
    const headers = {
      'User-Agent': USER_AGENT,
      Referer: `https://servicewechat.com/${this.app.appId}/1/page-frame.html`,
      Accept: 'application/json, text/plain, */*',
      'content-type': 'application/json',
    };
    if (this.token) headers.Authorization = this.token;
    return headers;
  }

  async request({ method = 'GET', apiPath, params = {}, data = {}, skipToken = false }) {
    const headers = this.headers();
    if (skipToken) delete headers.Authorization;

    let response;
    try {
      response = await this.a.request({
        method,
        url: this.app.apiBase + (apiPath.startsWith('/') ? apiPath : `/${apiPath}`),
        headers,
        query: method === 'GET' ? params : undefined,
        body: method === 'GET' ? undefined : data,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    const result = response.data;
    if (response.status !== 200) {
      const error = new ApiError(
        'HTTP ' + response.status + '：' + JSON.stringify(result).slice(0, 200),
        undefined,
        response.status,
      );
      if (response.status === 401 || response.status === 403 || isAuthError(error)) {
        throw new SessionExpiredError(error.message);
      }
      throw error;
    }

    const responseStatus = result && result.ResponseStatus;
    if (responseStatus) {
      const code = Number(responseStatus.ErrorCode);
      if (code !== 0) {
        const message = `${responseStatus.Message || JSON.stringify(result)}(${responseStatus.ErrorCode})`;
        const error = new ApiError(message, responseStatus.ErrorCode, response.status);
        if (isAuthError(error)) throw new SessionExpiredError(message);
        throw error;
      }
      return result.Data;
    }

    if (
      result &&
      typeof result.code !== 'undefined' &&
      Number(result.code) !== 0 &&
      Number(result.code) !== 200
    ) {
      const message = result.msg || result.message || JSON.stringify(result).slice(0, 200);
      const error = new ApiError(message, result.code, response.status);
      if (isAuthError(error)) throw new SessionExpiredError(message);
      throw error;
    }

    if (result && typeof result === 'object') {
      if (typeof result.Data !== 'undefined') return result.Data;
      if (typeof result.data !== 'undefined') return result.data;
    }
    return result;
  }

  applyToken(data = {}) {
    this.token = data.token || data.Token || '';
    this.openId = data.openId || data.OpenId || '';
    this.mallCode = data.mallCode || data.MallCode || '';
    this.h5Prefix = data.h5Prefix || data.RoterPrefix || '';
    this.customerName = data.customerName || data.CustomerName || '';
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
        openId: this.openId,
        mallCode: this.mallCode,
        h5Prefix: this.h5Prefix,
        customerName: this.customerName,
        appid: this.app.appId,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearToken() {
    this.token = '';
    await this.a.cacheDelete('auth');
  }

  async getLoginCode() {
    const code = await this.a.getCode({ appId: this.app.appId });
    if (!code) throw new Error('YYB 未返回 code');
    return code;
  }

  async login() {
    const loginApis = [
      '/ykb_huiyuan/api/v3/MembeGameLogin/appletLogin',
      '/ykbmini/api/v1/HomeAny/appletLogin',
    ];
    let lastError = null;
    let noToken = false;
    let registerHint = false;

    for (const apiPath of loginApis) {
      try {
        const code = await this.getLoginCode();
        const data = await this.request({
          method: 'POST',
          apiPath,
          skipToken: true,
          data: {
            Code: code,
            AppId: this.app.appId,
            WechatVersion: this.app.wechatVersion,
            MobilePlatform: this.app.mobilePlatform,
            MallCode: this.mallCode || '',
            TemplateVersion: this.app.templateVersion,
            extra: { q: '' },
          },
        });
        this.applyToken(data || {});
        if (!this.token) {
          noToken = true;
          throw new ApiError(`登录响应无Token: ${JSON.stringify(data).slice(0, 200)}`, undefined, 200);
        }
        await this.saveToken();
        this.a.ctx.log.info(
          `登录成功(${apiPath})：${this.customerName || ''} openId=${this.openId || ''}`,
        );
        return;
      } catch (error) {
        lastError = error;
        if (isRegisterMessage(error.message)) registerHint = true;
        this.a.ctx.log.warn(`登录接口 ${apiPath} 失败：${error.message || error}`);
      }
    }

    if (noToken || registerHint) {
      throw this.a.ctx.manualRequired(
        '盈客宝登录未返回 token，请先在盈客宝电玩/爱游乐东方小程序完成注册：' +
          (lastError ? lastError.message : ''),
        { details: { action: 'register' } },
      );
    }
    throw lastError || new Error('登录失败');
  }

  async checkToken() {
    try {
      await this.request({ apiPath: '/ykb_huiyuan/api/v1/MemberMine/Info' });
      return true;
    } catch {
      return false;
    }
  }

  async getMemberInfo() {
    const data = await this.request({ apiPath: '/ykb_huiyuan/api/v1/MemberMine/Info' });
    const source = data || {};
    const name = source.Name || source.NickName || this.customerName || '未知';
    const phone = source.Phone ? ` ${maskPhone(source.Phone)}` : '';
    const assets = await this.getAssets(source);
    this.a.ctx.log.info(
      `会员：${name}${phone} 代币=${assets.coin} 金币=${assets.goldCoin} 积分=${assets.integral} ` +
        `彩票=${assets.ticket} 优惠券=${assets.coupon}`,
    );
    return { raw: source, name, phone, assets };
  }

  async getAssets(memberInfo = {}) {
    const assets = {
      coin: firstValue(memberInfo, ['MyScrip', 'Coin', 'CoinAmount', 'Scrip', 'Balance']),
      goldCoin: firstValue(memberInfo, ['GoldCoin', 'GoldCoinAmount']),
      integral: firstValue(memberInfo, ['ARTotalIntegral', 'Integral', 'Exchange', 'Points']),
      ticket: firstValue(memberInfo, ['Ticket', 'TicketPackage', 'TicketCount', 'Lottery']),
      coupon: firstValue(memberInfo, ['Coupon', 'CouponCount']),
    };

    try {
      const data = await this.request({
        apiPath: '/ykb_huiyuan/api/v1/Member/GetMemberStoredValue',
      });
      const list = [
        ...(Array.isArray(data) ? data : []),
        ...(Array.isArray(data && data.List) ? data.List : []),
        ...(Array.isArray(data && data.Data) ? data.Data : []),
        ...(Array.isArray(data && data.LeaguerValues) ? data.LeaguerValues : []),
        ...(Array.isArray(data && data.Data && data.Data.LeaguerValues)
          ? data.Data.LeaguerValues
          : []),
        ...(Array.isArray(data && data.StoredValueList) ? data.StoredValueList : []),
      ];
      const source = Array.isArray(data) ? {} : data || {};
      const assignIfPresent = (key, keys) => {
        const value = firstValueOrNull(source, keys);
        if (value !== null) assets[key] = value;
      };
      assignIfPresent('coin', [
        'BalanceNum',
        'MyScrip',
        'Coin',
        'CoinAmount',
        'Scrip',
        'Balance',
        'StoredCoin',
        'GameCoin',
      ]);
      assignIfPresent('goldCoin', ['GoldCoin', 'GoldCoinAmount']);
      assignIfPresent('integral', ['ARTotalIntegral', 'Integral', 'Exchange', 'Points', 'Point']);
      assignIfPresent('ticket', ['Ticket', 'TicketPackage', 'TicketCount', 'Lottery', 'LotteryTicket']);
      assignIfPresent('coupon', ['Coupon', 'CouponCount']);
      for (const item of list) {
        const type = String(
          item.Equity ||
            item.Type ||
            item.StoredValueType ||
            item.StoreCategory ||
            item.Category ||
            item.Name ||
            item.Title ||
            item.Key ||
            '',
        );
        const amount = firstValueOrNull(item, [
          'BalanceNum',
          'Balance',
          'AllAmount',
          'Amount',
          'Num',
          'Count',
          'Value',
          'Total',
          'Available',
          'StoredValue',
        ]);
        if (amount === null) continue;
        if (/GoldCoin|金币/i.test(type)) assets.goldCoin = amount;
        else if (/Ticket|TicketPackage|彩票|票/i.test(type)) assets.ticket = amount;
        else if (/Coupon|优惠券|券/i.test(type)) assets.coupon = amount;
        else if (/Integral|Point|积分|Exchange/i.test(type)) assets.integral = amount;
        else if (/Coin|代币|MyScrip|币/i.test(type)) assets.coin = amount;
      }
    } catch (error) {
      if (isSessionError(error)) throw error;
      this.a.ctx.log.warn('查询储值资产失败：' + (error.message || error));
    }

    return assets;
  }

  async safeGetMemberInfo() {
    try {
      return await this.getMemberInfo();
    } catch (error) {
      if (isSessionError(error)) throw error;
      this.a.ctx.log.warn('查询会员信息失败：' + (error.message || error));
      return null;
    }
  }

  async tryMemberCheckIn() {
    try {
      const detail = await this.request({
        apiPath: '/ykb_huiyuan/api/v1/MemberCheckIn/GetDetail',
        params: monthRange(this.a.ctx.time.now()),
      });
      const dailyReward =
        detail && Array.isArray(detail.RewardRules)
          ? detail.RewardRules.find((item) => item.CycleType === 'Daily')
          : null;
      const dailyText = dailyReward
        ? `${dailyReward.Amount}${dailyReward.RewardAlias || ''}`
        : '未知';
      this.a.ctx.log.info(
        `会员签到状态：已连续${(detail && detail.Days) ?? 0}天 今日奖励=${dailyText}`,
      );

      if (detail && detail.IsCheckIn) {
        this.a.ctx.log.info('今日已签到');
        return { done: true, alreadyDone: true, message: '今日已签到' };
      }

      const result = await this.request({ apiPath: '/ykb_huiyuan/api/v1/MemberCheckIn/Submit' });
      let after = null;
      try {
        after = await this.request({
          apiPath: '/ykb_huiyuan/api/v1/MemberCheckIn/GetDetail',
          params: monthRange(this.a.ctx.time.now()),
        });
      } catch (error) {
        if (isSessionError(error)) throw error;
        this.a.ctx.log.warn('签到后查询签到状态失败：' + (error.message || error));
      }
      const message = '签到成功' + (result && result.Message ? `: ${result.Message}` : '');
      this.a.ctx.log.info(message + ` signed=${!!(after && after.IsCheckIn)}`);
      return {
        done: true,
        alreadyDone: false,
        message,
        signed: !!(after && after.IsCheckIn),
      };
    } catch (error) {
      if (isSessionError(error)) throw error;
      this.a.ctx.log.warn('会员签到接口不可用，改用任务签到：' + (error.message || error));
      return { done: false, alreadyDone: false, message: error.message || String(error) };
    }
  }

  async getTaskList(taskType = 'AllTask') {
    const data = await this.request({
      apiPath: '/hdb/api/v1/ClientTask/GetTaskListFromYDG',
      params: { TaskType: taskType },
    });
    return (data && data.List) || (data && data.Data && data.Data.List) || (data && data.list) || [];
  }

  isSignTask(task = {}) {
    return /签到|每日|天天|登录|打卡|check.?in|sign/i.test(
      [task.TaskName, task.Name, task.Remark, task.Title, task.TaskType, task.TypeName]
        .filter(Boolean)
        .join(' '),
    );
  }

  async getTaskDetail(task) {
    if (task.UserTaskID) {
      return this.request({
        apiPath: '/hdb/api/v1/ClientTask/GetUserTaskDetail',
        params: { UserTaskID: task.UserTaskID },
      });
    }
    return this.request({
      apiPath: '/hdb/api/v1/ClientTask/GetTaskDetail',
      params: { TaskID: task.TaskID },
    });
  }

  async receiveTask(taskDetail, sourceTask) {
    const userTaskId =
      (taskDetail && (taskDetail.UserTaskId || taskDetail.UserTaskID)) ||
      (sourceTask && sourceTask.UserTaskID) ||
      '';
    if (!userTaskId) throw new Error('缺少 UserTaskId');
    const data = await this.request({
      method: 'POST',
      apiPath: '/hdb/api/v1/ClientTask/ReceiveTaskRewards',
      data: { UserTaskId: userTaskId },
    });
    const text = rewardText((data && data.Rewards) || (data && data.RewardList) || []);
    this.a.ctx.log.info(`领取任务奖励成功${text ? `: ${text}` : ''}`);
    return text;
  }

  async handleTask(task) {
    const name = task.TaskName || task.Name || task.TaskID || '未知任务';
    let detail = (await this.getTaskDetail(task)) || {};
    detail.Status = normalizeStatus(detail.Status);
    this.a.ctx.log.info(`任务「${name}」状态=${detail.Status || '未知'}`);

    if (detail.Status === 'Complete') {
      if (detail.RewardReceiveStatus === 'UnReceive') {
        const text = await this.receiveTask(detail, task);
        return {
          name,
          ok: true,
          alreadyDone: false,
          message: `任务奖励已领取${text ? `: ${text}` : ''}`,
        };
      }
      return { name, ok: true, alreadyDone: true, message: `任务已完成: ${name}` };
    }

    if (!task.TaskID) {
      return { name, ok: false, alreadyDone: false, message: `任务「${name}」缺少 TaskID` };
    }
    const challenge = await this.request({
      method: 'POST',
      apiPath: '/hdb/api/v1/ClientTask/ReceiveTask',
      data: { ID: task.TaskID },
    });
    const userTaskId = challenge && (challenge.UserTaskId || challenge.UserTaskID);
    if (!userTaskId) {
      return { name, ok: false, alreadyDone: false, message: `任务「${name}」未返回 UserTaskId` };
    }

    detail = (await this.getTaskDetail({ UserTaskID: userTaskId })) || {};
    detail.Status = normalizeStatus(detail.Status);
    if (detail.Status === 'Complete' && detail.RewardReceiveStatus === 'UnReceive') {
      const text = await this.receiveTask(detail, { ...task, UserTaskID: userTaskId });
      return {
        name,
        ok: true,
        alreadyDone: false,
        message: `任务奖励已领取${text ? `: ${text}` : ''}`,
      };
    }
    return {
      name,
      ok: false,
      alreadyDone: false,
      message: `任务「${name}」状态=${detail.Status || '未知'}`,
    };
  }

  async tryTaskSign() {
    try {
      const tasks = await this.getTaskList();
      const signTasks = tasks.filter((task) => this.isSignTask(task));
      if (!signTasks.length) {
        this.a.ctx.log.info('未找到签到/每日任务');
        return {
          done: false,
          alreadyDone: false,
          message: '未找到签到/每日任务',
          items: [],
        };
      }

      const items = [];
      for (const task of signTasks) {
        try {
          const item = await this.handleTask(task);
          items.push(item);
          this.a.ctx.log.info(item.message);
        } catch (error) {
          if (isSessionError(error)) throw error;
          const item = {
            name: task.TaskName || task.Name || task.TaskID || '未知任务',
            ok: false,
            alreadyDone: false,
            message: error.message || String(error),
          };
          items.push(item);
          this.a.ctx.log.warn(`任务签到失败：${item.message}`);
        }
      }

      const successItems = items.filter((item) => item.ok);
      const newItems = successItems.filter((item) => !item.alreadyDone);
      const done = successItems.length > 0;
      const alreadyDone = successItems.length > 0 && newItems.length === 0;
      return {
        done,
        alreadyDone,
        message:
          newItems.length > 0
            ? `任务签到完成 ${newItems.length} 个`
            : alreadyDone
              ? '签到任务此前已完成'
              : '任务签到未完成',
        items,
      };
    } catch (error) {
      if (isSessionError(error)) throw error;
      this.a.ctx.log.warn('任务签到失败：' + (error.message || error));
      return {
        done: false,
        alreadyDone: false,
        message: `任务签到失败: ${error.message || error}`,
        items: [],
      };
    }
  }

  async execute() {
    const before = await this.safeGetMemberInfo();
    const sign = await this.tryMemberCheckIn();
    const task = sign.done ? null : await this.tryTaskSign();
    let after = before;
    try {
      after = await this.safeGetMemberInfo();
    } catch (error) {
      if (isSessionError(error)) throw error;
      this.a.ctx.log.warn('签到后查询会员信息失败：' + (error.message || error));
    }

    const assets = (after && after.assets) || (before && before.assets) || {};
    const member = after || before;
    const ok = sign.done || !!(task && task.done);
    const alreadyDone = !!sign.alreadyDone || !!(task && task.alreadyDone);
    let message;
    if (sign.done) {
      message = sign.message;
    } else if (task && task.done) {
      message = task.message;
    } else {
      message = `会员签到失败：${sign.message}`;
      if (task) message += `；任务签到失败：${task.message}`;
    }

    return {
      ok,
      alreadyDone,
      message,
      data: {
        member: member ? { name: member.name, phone: member.phone } : null,
        assets,
        sign,
        task,
      },
    };
  }

  async run() {
    const cached = await this.loadCachedToken();
    if (cached) {
      this.a.ctx.log.info('使用缓存 token');
      if (!(await this.checkToken())) {
        await this.clearToken();
        this.a.ctx.log.info('缓存 token 失效，重新登录');
      }
    }

    if (!this.token) await this.login();

    let retried = false;
    for (;;) {
      try {
        return await this.execute();
      } catch (error) {
        if (retried || !isSessionError(error)) throw error;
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
    const task = new YkbTask(adapter);
    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('盈客宝登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    const integral = result.data && result.data.assets ? numeric(result.data.assets.integral) : null;
    if (integral !== null) {
      await ctx.points.sync({
        balance: integral,
        estimated: false,
        rulesText: '盈客宝会员签到/签到任务奖励，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: integral === null ? undefined : { pointsAfter: integral },
      data: result.data,
    };
  },
  YkbTask,
  __test: { monthRange, normalizeStatus, rewardText, firstValue, numeric, isAuthError },
};
