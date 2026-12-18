'use strict';

/**
 * 骁龙骁友会小程序每日任务。
 *
 * 迁移自青龙脚本 wx_xlxyh.js：
 *   - POST /api/user/getOpenId {code} -> {openId, sessionKey, userInfo}
 *   - 之后所有请求把 userId / sessionKey / openId 放在请求头
 *   - sign = md5(joinJson(params) + requestId + timestamp)，requestId 保留源码的 32 位 quirk
 *   - 签到和抽奖前必须先发一次点击埋点，否则服务端回 40001 / 非法请求
 *   - 成功码："200" / "40003"，会话失效码："40001"
 *   - 阅读 5 分钟与 VLOG 1 分钟只能真等待；默认任务超时 120s 时自动跳过
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx026c06df6adc5d06';
const PAGE_VERSION = '644';
const API_BASE = 'https://miniprogram-service.qualcomm.cn/qualcomm-app';
const CACHE_TTL_SECONDS = 7 * 86400;

const EP_GET_OPENID = '/api/user/getOpenId';
const EP_USER_INFO = '/api/user/info';
const EP_BIND_PHONE = '/api/user/bindPhone';
const EP_SIGN_LIST = '/api/user/signList';
const EP_SIGN_IN = '/api/user/signIn';
const EP_TASK_DAILY = '/api/home/taskDaily';
const EP_DRAW_LIST = '/api/luckDraw/list';
const EP_GET_LUCK = '/api/luckDraw/getLuck';
const EP_BURY_POINT = '/api/buryPointApp/save';
const EP_ARTICLES = '/api/home/articles';
const EP_ARTICLE_LIKE = '/api/article/like';
const EP_ENTER_READ = '/api/article/enterReadDaily';
const EP_EXIT_READ = '/api/article/exitReadDaily';
const EP_VLOG_LIST = '/api/article/vlogList';
const EP_VLOG_PLAY = '/api/article/vlogPlay';
const EP_SYS_CONFIG = '/api/sysConfig/detail';
const EP_QUIZ_DETAIL = '/api/interactQuestion/detail';

const LUCK_ACTIVITY_ID = 7;
const READ_SECONDS = 300;
const VLOG_SECONDS = 60;
const VLOG_SWITCH_KEY = 'task_switch_DAILY_PLAY_VIDEO_1_MINUTES';

const SUCCESS_CODES = new Set(['200', '40003']);
const CODE_SESSION_EXPIRED = '40001';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI ' +
  'MiniProgramEnv/Windows WindowsWechat/WMPF WindowsWechat(0x63090a13) ' +
  'UnifiedPCWindowsWechat(0xf254162e) XWEB/18151';

/** 业务或网络错误。 */
class ApiError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
  }
}

/** 未注册（getOpenId 返回 userInfo.id=0）。 */
class RegisterRequiredError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RegisterRequiredError';
    this.details = details || { action: 'register' };
  }
}

/** 手机号注册失败。 */
class RegistrationError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RegistrationError';
    this.details = details || { action: 'register' };
  }
}

/** 源码 joinJson：对象自身枚举顺序，值做 encodeURIComponent。 */
function joinJson(data) {
  let out = '';
  let index = 0;
  for (const key in data || {}) {
    if (index > 0) out += '&';
    out += `${key}=${encodeURIComponent(data[key])}`;
    index += 1;
  }
  return out;
}

/**
 * 源码 uuid() 无参调用：第 8/13/18/23 位被置成 undefined，join 后实际是 32 位十六进制。
 * 服务端不校验签名，但保持与真机一致。
 */
function requestId() {
  const chars = [];
  for (let i = 0; i < 36; i += 1) {
    chars[i] = '0123456789abcdef'.substr(Math.floor(16 * Math.random()), 1);
  }
  chars[14] = '4';
  chars[19] = '0123456789abcdef'.substr((3 & parseInt(chars[19], 16)) | 8, 1);
  chars[8] = chars[13] = chars[18] = chars[23] = undefined;
  return chars.join('');
}

function bizCode(result) {
  return String((result && result.code) ?? '');
}

function isSuccess(result) {
  return SUCCESS_CODES.has(bizCode(result));
}

function isAlreadyDone(message) {
  return /已签|已经签|签到过|重复|已完成|已领|already/i.test(String(message || ''));
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function stripHtml(text = '') {
  return String(text || '')
    .replace(/<[^>]*>/g, '')
    .trim();
}

function cut(text = '', n = 26) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  return value.length > n ? `${value.slice(0, n)}…` : value;
}

class XlxyhTask {
  constructor(adapter, action) {
    this.a = adapter;
    this.action = String(action || '');
    this.userId = 0;
    this.sessionKey = '';
    this.openId = '';
    this.userInfo = {};
  }

  getHeaders(body, requestIdValue, timestamp, withSession) {
    return {
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      userId: withSession ? String(this.userId || 0) : '0',
      sessionKey: withSession ? this.sessionKey || '' : '',
      openId: withSession ? this.openId || '' : '',
      timestamp: String(timestamp),
      requestId: requestIdValue,
      sign: this.a.ctx.crypto.md5(body + requestIdValue + timestamp).toLowerCase(),
      'User-Agent': USER_AGENT,
      Referer: `https://servicewechat.com/${MINI_APP_ID}/${PAGE_VERSION}/page-frame.html`,
      Accept: '*/*',
      xweb_xhr: '1',
    };
  }

  async request(endpoint, { method = 'GET', data = null, withSession = true, retry = true } = {}) {
    const body = joinJson(data);
    const timestamp = Date.now();
    const requestIdValue = requestId();
    const upperMethod = String(method).toUpperCase();
    let url = API_BASE + endpoint;
    if (upperMethod === 'GET' && body) url += `?${body}`;

    let response;
    try {
      response = await this.a.request({
        method: upperMethod,
        url,
        headers: this.getHeaders(body, requestIdValue, timestamp, withSession),
        rawBody: upperMethod === 'GET' ? undefined : body,
        timeoutMs: 30000,
      });
    } catch (error) {
      return { code: '-1', message: error.message || '网络错误' };
    }

    let result = response.data;
    if (typeof result === 'string') {
      try {
        result = JSON.parse(result);
      } catch (error) {
        result = { code: '-1', message: result.slice(0, 200) };
      }
    }
    if (!result || typeof result !== 'object') result = {};

    if (bizCode(result) === CODE_SESSION_EXPIRED && retry) {
      this.a.ctx.log.info('会话失效，重新登录后重试');
      try {
        await this.login(true);
        return this.request(endpoint, { method, data, withSession, retry: false });
      } catch (error) {
        if (error instanceof RegisterRequiredError) throw error;
        this.a.ctx.log.warn('重新登录失败：' + (error.message || error));
      }
    }
    return result;
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (!cached || !cached.userId || !cached.sessionKey) return false;
    this.userId = Number(cached.userId);
    this.sessionKey = String(cached.sessionKey);
    this.openId = String(cached.openId || '');
    return true;
  }

  async saveCache() {
    if (!this.userId || !this.sessionKey) return;
    await this.a.cacheSet(
      'auth',
      {
        userId: this.userId,
        sessionKey: this.sessionKey,
        openId: this.openId,
        nick: this.userInfo.nick || '',
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.userId = 0;
    this.sessionKey = '';
    this.openId = '';
    this.userInfo = {};
    await this.a.cacheDelete('auth');
  }

  /** 只读校验会话：/api/user/info 通了就说明 userId+sessionKey 有效。 */
  async loadUserInfo(retry = false) {
    const result = await this.request(EP_USER_INFO, {
      data: { userId: this.userId },
      retry,
    });
    if (!isSuccess(result) || !result.data || !result.data.id) return false;
    this.userInfo = result.data;
    return true;
  }

  /** wx.login code -> getOpenId -> {openId, sessionKey, userInfo}。 */
  async loginByWxCode() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const result = await this.request(EP_GET_OPENID, {
      method: 'POST',
      data: { code },
      withSession: false,
      retry: false,
    });
    if (!isSuccess(result)) {
      throw new ApiError(`getOpenId 失败：${result.message || bizCode(result)}`, result.code);
    }
    const data = result.data || {};
    const id = Number((data.userInfo && data.userInfo.id) || 0);
    this.userId = id;
    this.sessionKey = String(data.sessionKey || '');
    this.openId = String(data.openId || '');
    this.userInfo = data.userInfo || {};

    if (!id) {
      throw new RegisterRequiredError(
        '该微信号还没在骁友会注册（userInfo.id=0），可用 register 动作绑定手机号注册',
        { action: 'register', step: 'getOpenId' },
      );
    }
    if (!this.sessionKey) {
      throw new ApiError('getOpenId 未返回 sessionKey', result.code);
    }
  }

  async login(force = false) {
    if (force) await this.clearCache();
    if (!force && this.userId && this.sessionKey) {
      if (await this.loadUserInfo(false)) {
        this.a.ctx.log.info('会话缓存有效');
        return true;
      }
      this.a.ctx.log.info('会话缓存已失效，重新登录');
      this.userId = 0;
      this.sessionKey = '';
      this.openId = '';
    }

    await this.loginByWxCode();
    if (!(await this.loadUserInfo(false))) {
      throw new ApiError('登录后读取用户信息失败', bizCode({}));
    }
    await this.saveCache();
    this.a.ctx.log.info('登录成功');
    return true;
  }

  /** 手机号授权注册（仅 register 动作）。userId=0 时通过 openId 关联。 */
  async register() {
    let phoneAuth;
    try {
      phoneAuth = await this.a.ctx.yyb.getPhoneAuth({ appId: MINI_APP_ID });
    } catch (error) {
      throw new RegistrationError(
        '获取手机号授权失败：' + (error && error.message ? error.message : String(error)),
        { action: 'register', step: 'getPhoneAuth' },
      );
    }

    const code = String((phoneAuth && (phoneAuth.code || phoneAuth.authCode)) || '').trim();
    if (!code) {
      throw new RegistrationError('YYB 未返回手机号授权 code，无法自动注册', {
        action: 'register',
        step: 'getPhoneAuth',
        resultKeys: phoneAuth && typeof phoneAuth === 'object' ? Object.keys(phoneAuth) : [],
      });
    }

    this.userId = 0;
    const result = await this.request(EP_BIND_PHONE, {
      method: 'POST',
      data: { userId: 0, code, type: '1' },
      retry: false,
    });
    if (!isSuccess(result)) {
      throw new RegistrationError(`bindPhone 失败：${result.message || bizCode(result)}`, {
        action: 'register',
        step: 'bindPhone',
        code: result.code,
      });
    }

    await this.login(true);
    if (!this.userId) {
      throw new RegistrationError('手机号绑定后仍未拿到 userId', {
        action: 'register',
        step: 'verify',
      });
    }
    this.a.ctx.log.info('手机号注册成功');
  }

  async ensureLogin() {
    const cached = await this.loadCache();
    if (cached && (await this.loadUserInfo(false))) {
      this.a.ctx.log.info('会话缓存有效');
      return;
    }
    if (cached) {
      this.a.ctx.log.info('会话缓存已失效，重新登录');
      this.userId = 0;
      this.sessionKey = '';
      this.openId = '';
    }

    try {
      await this.login();
    } catch (error) {
      if (error instanceof RegisterRequiredError && this.action === 'register') {
        this.a.ctx.log.info('用户触发注册，开始手机号授权');
        await this.register();
      } else {
        throw error;
      }
    }
  }

  /**
   * 点击埋点 —— 签到和抽奖的前置条件。
   * 真机点按钮会先发它；不发时 signIn 恒回 40001、getLuck 回「非法请求」。
   */
  async buryPoint(page) {
    const config = {
      sign: { urlPath: 'pages/task-center/index', urlName: '任务中心', elementName: '每日签到' },
      wheel: { urlPath: 'pages/wheel/index', urlName: '幸运大转盘', elementName: '立即抽奖' },
    }[page];
    const result = await this.request(EP_BURY_POINT, {
      method: 'POST',
      data: {
        userId: this.userId,
        openId: this.openId || '',
        activitySource: 'Xcx_MeiRiRenWu',
        urlPath: config.urlPath,
        urlName: config.urlName,
        elementName: config.elementName,
        elementType: '页面',
        eventNameEn: 'MPClick',
      },
      retry: false,
    });
    await this.a.sleep(400 + Math.floor(Math.random() * 700));
    return isSuccess(result);
  }

  async signTask() {
    const list = await this.request(EP_SIGN_LIST, { data: { userId: this.userId } });
    if (!isSuccess(list)) {
      return { ok: false, message: `读取签到状态失败：${list.message || bizCode(list)}` };
    }

    let info = list.data || {};
    let signed = Number(info.isSignToday) === 1;
    let continuity = numeric(info.signContinuityMonth);

    if (signed) {
      return {
        ok: true,
        alreadyDone: true,
        message: `今日已签到（本月连续 ${continuity === null ? 0 : continuity} 天）`,
        gain: null,
        continuity,
      };
    }

    if (!(await this.buryPoint('sign'))) {
      this.a.ctx.log.warn('签到前置埋点没成功，继续试签到（大概率会被拒）');
    }

    // retry:false —— 这里的 40001 通常是前置埋点没被认下，重登没用
    const result = await this.request(EP_SIGN_IN, {
      data: { userId: this.userId },
      retry: false,
    });

    if (isSuccess(result) && result.data) {
      const gain = numeric(result.data.coreCoin);
      try {
        const after = await this.request(EP_SIGN_LIST, { data: { userId: this.userId } });
        if (isSuccess(after) && after.data) {
          info = after.data;
          continuity = numeric(info.signContinuityMonth);
        }
      } catch (error) {
        this.a.ctx.log.warn('签到后刷新签到状态失败：' + (error.message || error));
      }
      return {
        ok: true,
        alreadyDone: false,
        message: `签到成功 芯动值+${gain === null ? 0 : gain}`,
        gain,
        continuity,
      };
    }
    if (isAlreadyDone(result.message)) {
      return { ok: true, alreadyDone: true, message: `今日已签到（${result.message}）`, gain: null, continuity };
    }
    if (bizCode(result) === CODE_SESSION_EXPIRED) {
      return {
        ok: false,
        message: '签到回 40001：前置埋点没被服务端认下，稍后重试或在小程序里手点一次',
      };
    }
    return { ok: false, message: `签到失败：${result.message || bizCode(result)}` };
  }

  async drawTask() {
    if (!(await this.buryPoint('wheel'))) {
      this.a.ctx.log.warn('抽奖前置埋点没成功，继续试（大概率会被拒）');
    }
    const list = await this.request(EP_DRAW_LIST, {
      data: { page: 1, userId: this.userId, activityId: LUCK_ACTIVITY_ID },
    });
    if (!isSuccess(list)) {
      return { ok: false, message: `读取抽奖信息失败：${list.message || bizCode(list)}` };
    }

    const data = list.data || {};
    const remain = Number(data.luckDrawCount || 0);
    const used = Number(data.luckDrawSumCount || 0) - remain;
    const free = Number(data.freeCountDay || 0);
    if (remain <= 0) return { ok: true, message: '抽奖次数已用完，跳过' };
    if (used >= free) {
      return {
        ok: true,
        message: `免费次数已用完（今日已抽 ${used}/${free}），再抽要扣 ${data.luckCoreCoin} 芯动值，跳过`,
      };
    }

    const result = await this.request(EP_GET_LUCK, {
      method: 'POST',
      data: { userId: this.userId, activityId: LUCK_ACTIVITY_ID },
    });
    if (isSuccess(result) && result.data) {
      return { ok: true, message: `抽奖成功：${result.data.name || '已中奖'}` };
    }
    if (isAlreadyDone(result.message)) {
      return { ok: true, message: `今日抽奖已完成（${result.message}）` };
    }
    if (/非法请求/.test(String(result.message || ''))) {
      return { ok: false, message: '抽奖回「非法请求」：前置埋点没被认下，稍后重试' };
    }
    return { ok: false, message: `抽奖失败：${result.message || bizCode(result)}` };
  }

  async fetchArticles() {
    const result = await this.request(EP_ARTICLES, {
      data: {
        page: 1,
        size: 20,
        userId: this.userId,
        type: 0,
        searchDate: '',
        articleShowPlace: '骁友资讯列表页',
      },
    });
    if (!isSuccess(result)) {
      this.a.ctx.log.warn(`读取资讯列表失败：${result.message || bizCode(result)}`);
      return [];
    }
    return (result.data && result.data.articleList) || [];
  }

  async likeTask(articles) {
    const target = articles.find((item) => Number(item.isLike) === 0);
    if (!target) return { ok: true, message: '列表里的文章都点过赞了，跳过' };
    const result = await this.request(EP_ARTICLE_LIKE, {
      data: { articleId: String(target.id), userId: this.userId },
    });
    if (isSuccess(result)) return { ok: true, message: `点赞成功：${cut(target.title)}` };
    if (isAlreadyDone(result.message)) return { ok: true, message: `已点赞（${result.message}）` };
    return { ok: false, message: `点赞失败：${result.message || bizCode(result)}` };
  }

  /** 阅读 5 分钟：服务端按 enter/exit 两次调用时间差计算，必须真等。 */
  async readTask(articles) {
    const target = articles.find((item) => Number(item.lookTimes || 0) < READ_SECONDS);
    if (!target) return { ok: true, message: '列表里的文章阅读时长都够了，跳过' };

    this.a.ctx.log.info(`开始阅读：${cut(target.title)}（已读 ${target.lookTimes || 0}s）`);
    const enter = await this.request(EP_ENTER_READ, {
      method: 'POST',
      data: { articleId: target.id, userId: this.userId },
    });
    if (!isSuccess(enter)) {
      return { ok: false, message: `进入阅读失败：${enter.message || bizCode(enter)}` };
    }

    const wait = READ_SECONDS + 5;
    this.a.ctx.log.info(`停留 ${wait}s（源码要求满 5 分钟）`);
    await this.a.sleep(wait * 1000);

    const exit = await this.request(EP_EXIT_READ, {
      method: 'POST',
      data: { articleId: target.id, userId: this.userId },
    });
    if (isSuccess(exit)) return { ok: true, message: '阅读任务已提交' };
    return { ok: false, message: `退出阅读失败：${exit.message || bizCode(exit)}` };
  }

  /** VLOG 1 分钟：进入前先看任务开关，服务端同样按 enter/exit 时间差计算。 */
  async vlogTask() {
    const config = await this.request(EP_SYS_CONFIG, {
      method: 'POST',
      data: { propertyKey: VLOG_SWITCH_KEY },
    });
    if (isSuccess(config) && String(config.data && config.data.propertyValue) === '0') {
      return { ok: true, message: 'VLOG 任务开关关闭，跳过' };
    }

    const list = await this.request(EP_VLOG_LIST, {
      data: { page: 1, size: 20, userId: this.userId, sortBy: 1 },
    });
    if (!isSuccess(list)) {
      return { ok: false, message: `读取 VLOG 列表失败：${list.message || bizCode(list)}` };
    }

    const records = (list.data && list.data.records) || [];
    const target = records.find((item) => Number(item.lookTimes || 0) < VLOG_SECONDS);
    if (!target) return { ok: true, message: '列表里的 VLOG 观看时长都够了，跳过' };

    this.a.ctx.log.info(`开始观看：${cut(target.title)}（已看 ${target.lookTimes || 0}s）`);
    const enter = await this.request(EP_ENTER_READ, {
      method: 'POST',
      data: { articleId: target.id, userId: this.userId },
    });
    if (!isSuccess(enter)) {
      return { ok: false, message: `进入 VLOG 失败：${enter.message || bizCode(enter)}` };
    }
    await this.request(EP_VLOG_PLAY, { data: { articleId: target.id } });

    const wait = VLOG_SECONDS + 5;
    this.a.ctx.log.info(`停留 ${wait}s（源码要求满 1 分钟）`);
    await this.a.sleep(wait * 1000);

    const exit = await this.request(EP_EXIT_READ, {
      method: 'POST',
      data: { articleId: target.id, userId: this.userId },
    });
    if (isSuccess(exit)) return { ok: true, message: 'VLOG 任务已提交' };
    return { ok: false, message: `退出 VLOG 失败：${exit.message || bizCode(exit)}` };
  }

  /** 互动答题只提示，不自动作答（接口不返回答案，每天只有一次机会）。 */
  async quizNotice() {
    const result = await this.request(EP_QUIZ_DETAIL, {
      method: 'POST',
      data: { userId: this.userId },
    });
    if (!isSuccess(result)) return { ok: false, message: '互动答题状态读取失败' };
    const data = result.data || {};
    if (Number(data.state) > 0) {
      const correct = Number(data.questionAnswerRecord && data.questionAnswerRecord.isCorrect) === 1;
      return { ok: true, message: `互动答题：今日已作答（${correct ? '答对' : '答错'}）` };
    }
    const question = data.question;
    if (!question) return { ok: true, message: '互动答题：暂无题目' };
    const options = (question.answers || [])
      .map((item) => `${item.answerNo}.${item.answer}`)
      .join('  ');
    return {
      ok: true,
      message: `互动答题未作答(+20)，需在小程序里作答：${cut(question.question, 60)}`,
      data: { options },
    };
  }

  async summary() {
    const result = await this.request(EP_TASK_DAILY, { data: { userId: this.userId } });
    let tasks = [];
    if (isSuccess(result) && Array.isArray(result.data)) {
      tasks = result.data.map((task) => ({
        name: stripHtml(task.name),
        done: Number(task.status) === 1,
      }));
      if (tasks.length) {
        this.a.ctx.log.info(
          '每日任务：' + tasks.map((task) => `${task.done ? '✔' : '✘'}${task.name}`).join(' '),
        );
      }
    }

    if (await this.loadUserInfo(false)) {
      this.a.ctx.log.info(
        `芯动值 ${this.userInfo.coreCoin} | 等级 ${this.userInfo.levelName || this.userInfo.level || '-'}`,
      );
    }
    await this.saveCache();
    return tasks;
  }

  async run() {
    await this.ensureLogin();

    const name = this.userInfo.nick || '-';
    this.a.ctx.log.info(`【${name}】芯动值 ${this.userInfo.coreCoin}`);

    const sign = await this.signTask();
    const draw = await this.drawTask();

    const articles = await this.fetchArticles();
    const like = articles.length ? await this.likeTask(articles) : { ok: true, message: '暂无资讯，跳过点赞' };
    const quiz = await this.quizNotice();

    const readEnabled = this.a.ctx.config.getBoolean('readTask', true);
    const enoughTime = Number(this.a.ctx.run.timeoutMs || 0) >= 480000;
    let read = { ok: true, message: '已跳过阅读任务' };
    let vlog = { ok: true, message: '已跳过 VLOG 任务' };
    if (!readEnabled) {
      this.a.ctx.log.info('readTask=false，跳过阅读 5 分钟 / VLOG 1 分钟');
    } else if (!enoughTime) {
      this.a.ctx.log.warn('当前任务超时不足 480s，跳过阅读 5 分钟 / VLOG 1 分钟');
    } else {
      if (articles.length) read = await this.readTask(articles);
      vlog = await this.vlogTask();
    }

    const tasks = await this.summary();
    const points = numeric(this.userInfo.coreCoin);

    return {
      ok: sign.ok,
      message: sign.message,
      alreadyDone: sign.alreadyDone,
      gain: sign.gain,
      continuity: sign.continuity,
      points,
      draw,
      like,
      read,
      vlog,
      quiz,
      tasks,
    };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const action = ctx.input && typeof ctx.input.action === 'string' ? ctx.input.action : '';
    const task = new XlxyhTask(adapter, action);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError || error instanceof RegistrationError) {
        throw ctx.manualRequired(error.message, { details: error.details || { action: 'register' } });
      }
      throw error;
    }

    const balance = typeof result.points === 'number' ? result.points : null;
    if (balance !== null) {
      await ctx.points.sync({
        balance,
        estimated: false,
        rulesText: '骁龙骁友会签到与每日任务获得芯动值，具体以小程序任务规则为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: {
        ...(balance === null ? {} : { pointsAfter: balance }),
        ...(typeof result.gain === 'number' ? { earned: result.gain } : {}),
        ...(typeof result.continuity === 'number' ? { signContinuityMonth: result.continuity } : {}),
      },
      data: {
        balance,
        gain: result.gain,
        continuity: result.continuity,
        draw: result.draw,
        like: result.like,
        read: result.read,
        vlog: result.vlog,
        quiz: result.quiz,
        tasks: result.tasks,
      },
    };
  },
  XlxyhTask,
  __test: { joinJson, requestId, bizCode, isSuccess, isAlreadyDone, numeric },
};
