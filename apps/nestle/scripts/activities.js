'use strict';

/**
 * 雀巢会员俱乐部积分任务同步。
 *
 * 解包接口：POST activityservice/api/task/getlist
 * 任务字段：task_guid/task_title/task_sub_desc/gift_num/gift_desc/
 *           task_status/user_join_num/join_num
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { NestleTask, TokenExpiredError } = require('./sign-in');

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function mapTask(item) {
  const current = numeric(item.user_join_num);
  const target = numeric(item.join_num);
  const done = Number(item.task_status) !== 0;
  return {
    externalId: String(item.task_guid || item.task_id || item.task_title || ''),
    name: item.task_title || item.task_name || '会员任务',
    description: item.task_sub_desc || '',
    type: 'task',
    points: numeric(item.gift_num),
    status: done ? 'completed' : 'available',
    progressCurrent: current === null ? (done ? 1 : 0) : current,
    progressTarget: target === null || target <= 0 ? 1 : target,
    action: item.task_url || item.url || '',
    raw: item,
  };
}

async function fetchTasks(task) {
  const result = await task.api(
    'POST',
    'activityservice/api/task/getlist',
    {},
    true,
  );
  if (Number(result.errcode) !== 200) {
    throw new Error(
      '任务查询失败（errcode=' +
        (result.errcode === undefined ? '未知' : result.errcode) +
        '）',
    );
  }
  return Array.isArray(result.data) ? result.data : [];
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new NestleTask(adapter);

    async function execute() {
      const cached = await task.cachedToken();
      if (cached) {
        task.authorization = cached;
        ctx.log.info('使用缓存 token');
      } else {
        await task.login();
      }
      return fetchTasks(task);
    }

    let list;
    try {
      list = await execute();
    } catch (error) {
      if (!(error instanceof TokenExpiredError)) throw error;
      ctx.log.warn('token 失效，清除缓存后重新登录');
      await adapter.cacheDelete('auth');
      task.authorization = '';
      list = await execute();
    }

    const activities = list
      .map(mapTask)
      .filter((activity) => activity.externalId && activity.name);
    await ctx.activities.sync(activities);

    return {
      ok: true,
      message: '同步会员任务 ' + activities.length + ' 个',
      data: { total: activities.length },
    };
  },
  __test: { mapTask },
};
