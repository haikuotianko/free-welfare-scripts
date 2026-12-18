'use strict';

/**
 * 骁龙骁友会每日签到与短任务。
 *
 * 只执行不会长时间等待的任务：签到、转盘抽奖、点赞、互动答题提示、任务汇总。
 * 阅读 5 分钟 / VLOG 1 分钟已拆分到 read-tasks.js（后台脚本）。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const {
  XlxyhTask,
  RegistrationError,
  RegisterRequiredError,
  joinJson,
  requestId,
  bizCode,
  isSuccess,
  isAlreadyDone,
  numeric,
  stripHtml,
  cut,
} = require('./common');

class SignInTask extends XlxyhTask {
  async run() {
    await this.ensureLogin();

    const name = this.userInfo.nick || '-';
    this.a.ctx.log.info(`【${name}】芯动值 ${this.userInfo.coreCoin}`);

    const sign = await this.signTask();
    const draw = await this.drawTask();

    const articles = await this.fetchArticles();
    const like = articles.length
      ? await this.likeTask(articles)
      : { ok: true, message: '暂无资讯，跳过点赞' };
    const quiz = await this.quizNotice();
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
      quiz,
      tasks,
    };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const action = ctx.input && typeof ctx.input.action === 'string' ? ctx.input.action : '';
    const task = new SignInTask(adapter, action);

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
        quiz: result.quiz,
        tasks: result.tasks,
      },
    };
  },
  SignInTask,
  __test: { joinJson, requestId, bizCode, isSuccess, isAlreadyDone, numeric, stripHtml, cut },
};
