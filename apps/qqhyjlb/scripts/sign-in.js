'use strict';

/**
 * 洽洽会员俱乐部每日签到。
 *
 * 迁移自青龙脚本 qqhyjlb.js：
 *   - mobile 登录拿 SESSION → upms 登录拿 token/loginId
 *   - GET/POST /vip/member/listUserSignLog、/vip/member/sign
 *   - /vip/member/getVipExtInfo 查积分
 *   - 未注册时抛 manualRequired；用户触发 action=register 时用手机号授权走
 *     /upms/wechat_user/updateBase + /vip/member/register
 */

const {
  createQqTask,
  SessionExpiredError,
  UnregisteredError,
  RegistrationError,
  maskPhone,
  numeric,
  todayParts,
} = require('./common');

function messageOf(data) {
  return maskPhone(String((data && (data.msg || data.message)) || '').trim());
}

class QqSignTask {
  constructor(task) {
    this.task = task;
  }

  async signOnce() {
    const { yearMonth, day } = todayParts();
    const listResult = await this.task.mobilePost('/vip/member/listUserSignLog', {
      yearMonth,
      tenantId: '1',
    });
    if (String(listResult.status) !== '0') {
      const listMessage = messageOf(listResult);
      if (/未查询到用户信息|未注册|未激活|请先注册/.test(listMessage)) {
        throw new UnregisteredError(listMessage);
      }
      return {
        ok: false,
        alreadyDone: false,
        message:
          '查询签到记录失败：' +
          (listMessage || JSON.stringify(listResult).slice(0, 200)),
      };
    }

    const list = Array.isArray(listResult.data) ? listResult.data : [];
    const signedToday = list.some((item) => item && String(item.dayMonth) === String(day));
    if (signedToday) {
      const last = list[list.length - 1] || {};
      return {
        ok: true,
        alreadyDone: true,
        message: '今日已签到' + (last.continueDays ? '，连续 ' + last.continueDays + ' 天' : ''),
      };
    }

    const result = await this.task.mobilePost('/vip/member/sign', {
      channel: '',
      tenantId: '1',
    });
    if (String(result.status) === '0') {
      const data = result.data && typeof result.data === 'object' ? result.data : {};
      const gain = numeric(data.point) ?? numeric(data.value);
      return {
        ok: true,
        alreadyDone: false,
        message: '签到成功' + (gain === null ? '' : '，积分+' + gain),
      };
    }

    const message = messageOf(result) || JSON.stringify(result).slice(0, 200);
    if (/已签到|每天只能签到一次|重复|今日已/.test(message)) {
      return { ok: true, alreadyDone: true, message: '今日已签到（' + message + '）' };
    }
    if (/未查询到用户信息|未注册|未激活|请先注册/.test(message)) {
      throw new UnregisteredError(message);
    }
    return { ok: false, alreadyDone: false, message: '签到失败：' + message };
  }

  async flow(action) {
    try {
      await this.task.checkRegistered();
    } catch (error) {
      if (!(error instanceof UnregisteredError)) throw error;
      this.task.adapter.ctx.log.info(
        action === 'register'
          ? '用户触发一键注册，开始手机号授权注册'
          : '账号未注册，自动使用手机号授权注册',
      );
      await this.task.register();
      await this.task.checkRegistered();
    }

    const sign = await this.signOnce();
    let ext = {};
    try {
      ext = await this.task.getExtInfo();
    } catch (error) {
      if (error instanceof SessionExpiredError) throw error;
      this.task.adapter.ctx.log.warn('签到后查询积分失败：' + (error.message || error));
    }
    return { sign, ext };
  }

  async run(action) {
    let outcome;
    try {
      outcome = await this.flow(action);
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) throw error;
      this.task.adapter.ctx.log.info('登录态失效，重新登录后重试一次');
      await this.task.clearCache();
      outcome = await this.flow(action);
    }

    const points = numeric(outcome.ext.point) ?? numeric(outcome.ext.points) ?? numeric(outcome.ext.integral);
    return {
      ok: outcome.sign.ok,
      alreadyDone: outcome.sign.alreadyDone,
      message: outcome.sign.message,
      points,
      nickname: this.task.state.nickname || '',
    };
  }
}

module.exports = {
  async run(ctx) {
    const task = createQqTask(ctx);
    const signTask = new QqSignTask(task);
    const action = ctx.input && typeof ctx.input.action === 'string' ? ctx.input.action : '';

    let result;
    try {
      result = await signTask.run(action);
    } catch (error) {
      if (error instanceof RegistrationError) {
        throw ctx.manualRequired(
          '洽洽会员一键注册失败：' + error.message + '。请在小程序内完成手机号登录/注册后重试',
          { details: { action: 'register', ...error.details } },
        );
      }
      if (error instanceof UnregisteredError) {
        throw ctx.manualRequired(
          '该微信号还没有在洽洽会员注册：' + error.message + '，可点击一键注册',
          { details: { action: 'register', ...error.details } },
        );
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'SESSION 已过期'));
      }
      throw error;
    }

    const points = typeof result.points === 'number' ? result.points : null;
    if (points !== null) {
      await ctx.points.sync({
        balance: points,
        estimated: false,
        rulesText: '洽洽会员每日签到积分，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: points === null ? undefined : { pointsAfter: points },
      data: {
        balance: points,
        nickname: result.nickname || undefined,
      },
    };
  },
  QqSignTask,
  __test: { numeric, todayParts },
};
