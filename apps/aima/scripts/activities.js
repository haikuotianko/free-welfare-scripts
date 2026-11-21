'use strict';

/**
 * 爱玛会员俱乐部积分任务同步。
 *
 * 解包接口：POST /aima/wxclient/vip/member/point_tasks:search
 * 响应：content[]，字段 pointValue/description/url/type/joinStatus/enabled/visible。
 */

const { createAima } = require('./common');

function mapActivity(item, index) {
  const externalId = String(
    item.id ?? item.taskId ?? item.url ?? item.description ?? 'task-' + (index + 1),
  );
  const done =
    item.joinStatus === 1 ||
    item.joinStatus === '1' ||
    item.finishStatus === 1 ||
    item.finishStatus === '1';

  return {
    externalId,
    name: item.description || item.name || '会员任务',
    type: item.type === 2 ? 'daily' : 'task',
    points: Number.isFinite(Number(item.pointValue)) ? Number(item.pointValue) : null,
    status: done ? 'completed' : 'available',
    progressCurrent: done ? 1 : 0,
    progressTarget: 1,
    action: item.url || '',
    raw: item,
  };
}

module.exports = {
  async run(ctx) {
    const aima = createAima(ctx);
    await aima.ensureToken();
    const response = await aima.request('vip/member/point_tasks:search', {
      method: 'POST',
      body: {},
    });
    if (response.status !== 200 || response.data.code !== 200) {
      throw new Error('读取积分任务失败：HTTP ' + response.status);
    }

    const list = Array.isArray(response.data.content) ? response.data.content : [];
    const activities = list
      .filter((item) => item && item.enabled !== false && item.visible !== false)
      .map(mapActivity);
    await ctx.activities.sync(activities);

    return {
      ok: true,
      message: '同步会员任务 ' + activities.length + ' 个',
      data: { total: activities.length },
    };
  },
  __test: { mapActivity },
};
