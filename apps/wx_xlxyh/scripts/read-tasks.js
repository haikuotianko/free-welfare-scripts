'use strict';

/**
 * 骁龙骁友会每日阅读任务（后台脚本）。
 *
 * 阅读文章 5 分钟、观看 VLOG 1 分钟需要真实等待：
 * 服务端按 enterReadDaily / exitReadDaily 时间差计算，不能伪造。
 * 请在该脚本设置中开启“后台允许”并配置足够超时，避免阻塞普通任务队列。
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

class ReadTasksTask extends XlxyhTask {
  async run() {
    await this.ensureLogin();

    const name = this.userInfo.nick || '-';
    this.a.ctx.log.info(`【${name}】芯动值 ${this.userInfo.coreCoin}`);

    const articles = await this.fetchArticles();
    const read = articles.length
      ? await this.readTask(articles)
      : { ok: true, message: '暂无资讯，跳过阅读' };
    const vlog = await this.vlogTask();
    const tasks = await this.summary();
    const points = numeric(this.userInfo.coreCoin);
    const ok = Boolean(read.ok && vlog.ok);
    const message =
      [read.message, vlog.message].filter(Boolean).join('；') ||
      (ok ? '阅读任务完成' : '阅读任务失败');

    return { ok, message, points, read, vlog, tasks };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const action = ctx.input && typeof ctx.input.action === 'string' ? ctx.input.action : '';
    const task = new ReadTasksTask(adapter, action);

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
        rulesText: '骁龙骁友会阅读与观看任务获得芯动值，具体以小程序任务规则为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      metrics: balance === null ? undefined : { pointsAfter: balance },
      data: {
        balance,
        read: result.read,
        vlog: result.vlog,
        tasks: result.tasks,
      },
    };
  },
  ReadTasksTask,
  __test: { joinJson, requestId, bizCode, isSuccess, isAlreadyDone, numeric, stripHtml, cut },
};
