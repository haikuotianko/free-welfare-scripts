'use strict';

/**
 * 风云再起北京奇豆查询。
 *
 * 解包接口：POST /mobile/business/sign/info/getCheckinInfo
 * 积分字段：body.integralCnt
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { FyzqTask, TokenExpiredError } = require('./sign-in');

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new FyzqTask(adapter);

    const cache = await adapter.cacheGet('auth', {});
    if (cache && cache.token) {
      task.token = String(cache.token);
      ctx.log.info('使用缓存 token');
    }

    async function query() {
      if (!task.token) await task.login();
      return task.checkinInfo();
    }

    let info;
    try {
      info = await query();
    } catch (error) {
      if (!(error instanceof TokenExpiredError)) throw error;
      ctx.log.warn('token 失效，重新登录');
      task.token = '';
      await task.login();
      info = await query();
    }

    const balance = numeric(info.integralCnt ?? info.integral ?? info.point);
    if (balance === null) {
      ctx.log.warn('签到信息字段：' + Object.keys(info || {}).join(','));
      throw ctx.businessError('points_missing', '签到信息未返回奇豆字段');
    }

    await ctx.points.sync({
      balance,
      estimated: false,
      rulesText: '签到得奇豆，具体以风云再起北京小程序页面为准',
    });

    return {
      ok: true,
      message: '当前奇豆 ' + balance,
      metrics: { pointsAfter: balance },
      data: { balance, signed: Number(info.checkStatus) !== 0 },
    };
  },
};
