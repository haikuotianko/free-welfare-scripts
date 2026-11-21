'use strict';

/**
 * 华住会积分查询。
 *
 * 解包接口：POST /personalCenter/rightAndInterest/getBriefInfo
 * 积分字段：content.basicInfo.point
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { HuazhuTask, SessionExpiredError, numeric } = require('./sign-in');

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new HuazhuTask(adapter);

    async function execute() {
      const member = await task.queryMember();
      return member.point;
    }

    task.sId = await task.cachedSId();
    let balance;
    if (task.sId) {
      ctx.log.info('使用缓存 sId');
      try {
        balance = await execute();
      } catch (error) {
        if (!(error instanceof SessionExpiredError)) throw error;
        ctx.log.warn('缓存 sId 失效，重新登录');
        task.sId = '';
      }
    }

    if (!task.sId) await task.login();
    if (balance === undefined || balance === null) {
      try {
        balance = await execute();
      } catch (error) {
        if (!(error instanceof SessionExpiredError)) throw error;
        await adapter.cacheDelete('auth');
        task.sId = '';
        await task.login();
        balance = await execute();
      }
    }

    const value = numeric(balance);
    if (value === null) {
      throw ctx.businessError('points_missing', '会员信息未返回积分字段');
    }

    await ctx.points.sync({
      balance: value,
      estimated: false,
      rulesText: '签到、订房和会员活动获得积分，具体以华住会小程序页面为准',
    });

    return {
      ok: true,
      message: '当前积分 ' + value,
      metrics: { pointsAfter: value },
      data: { balance: value },
    };
  },
};
