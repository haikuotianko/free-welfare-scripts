'use strict';

/**
 * 好人家积分查询。
 *
 * 解包接口：POST /api3/onecrm/point/ec/mbp/userInfo/queryUserAssetInfo
 * 来源：analysis/packages/hrj/unpacked/cloud-fe-yunsdk-platform/RAW/utils/retail.api.js
 * 资产字段以接口返回为准，脚本兼容常见的积分类字段。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { HrjTask, TokenExpiredError } = require('./sign-in');

const POINT_KEYS = [
  'point',
  'points',
  'pointBalance',
  'pointValue',
  'availablePoint',
  'availablePoints',
  'totalPoint',
  'totalPoints',
  'score',
  'integral',
  'balance',
];

function findPoint(value, depth, path) {
  if (!value || typeof value !== 'object' || (depth || 0) > 5) return null;
  for (const key of POINT_KEYS) {
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      const number = Number(value[key]);
      if (Number.isFinite(number)) {
        return { value: number, path: (path ? path + '.' : '') + key };
      }
    }
  }
  for (const [key, child] of Object.entries(value)) {
    if (child && typeof child === 'object') {
      const found = findPoint(child, (depth || 0) + 1, (path ? path + '.' : '') + key);
      if (found) return found;
    }
  }
  return null;
}

async function query(task) {
  return task.request('/onecrm/point/ec/mbp/userInfo/queryUserAssetInfo', {
    customInfo: task.customInfo(),
    request: {},
    targetBasicInfo: {
      productId: 146,
      productInstanceId: '8689224273',
    },
  });
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new HrjTask(adapter);

    const cached = await adapter.cacheGet('auth', {});
    if (cached && cached.token) {
      task.session = cached;
      ctx.log.info('使用缓存 token');
    }

    let data;
    try {
      if (!task.session.token) await task.login();
      data = await query(task);
    } catch (error) {
      if (!(error instanceof TokenExpiredError)) throw error;
      ctx.log.warn('token 失效，重新登录');
      task.session = {};
      await task.login();
      data = await query(task);
    }

    const found = findPoint(data, 0, '');
    if (!found) {
      ctx.log.warn('资产响应：' + JSON.stringify(data).slice(0, 800));
      throw ctx.businessError('points_missing', '资产接口未返回可识别的积分字段');
    }
    ctx.log.info('积分字段：' + found.path);

    await ctx.points.sync({
      balance: found.value,
      estimated: false,
      rulesText: '签到和会员活动获得积分，具体以好人家小程序页面为准',
    });

    return {
      ok: true,
      message: '当前积分 ' + found.value,
      metrics: { pointsAfter: found.value },
      data: { balance: found.value, field: found.path },
    };
  },
  __test: { findPoint },
};
