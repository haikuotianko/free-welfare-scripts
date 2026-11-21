'use strict';

/**
 * 雀巢会员俱乐部巢币查询。
 *
 * 解包接口：POST pointsservice/api/Points/getuserbalance
 * 来源：analysis/packages/nestle/unpacked/83BC...js
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { NestleTask, TokenExpiredError, pointsOf } = require('./sign-in');

function numeric(value) {
  if (value === undefined || value === null || value === '' || value === '未知') {
    return null;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

async function fetchBalance(task) {
  const result = await task.api(
    'POST',
    'pointsservice/api/Points/getuserbalance',
    {},
    true,
  );
  if (Number(result.errcode) !== 200) {
    throw new Error(
      '巢币查询失败（errcode=' +
        (result.errcode === undefined ? '未知' : result.errcode) +
        '）' +
        (result.errmsg ? '：' + result.errmsg : ''),
    );
  }
  return numeric(pointsOf(result));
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
      return fetchBalance(task);
    }

    let balance;
    try {
      balance = await execute();
    } catch (error) {
      if (!(error instanceof TokenExpiredError)) throw error;
      ctx.log.warn('token 失效，清除缓存后重新登录');
      await adapter.cacheDelete('auth');
      task.authorization = '';
      balance = await execute();
    }

    if (balance === null) {
      throw ctx.businessError('points_missing', '巢币接口未返回可用余额');
    }

    await ctx.points.sync({
      balance,
      estimated: false,
      rulesText: '签到和会员活动获得巢币，具体以雀巢会员俱乐部小程序页面为准',
    });

    return {
      ok: true,
      message: '当前巢币 ' + balance,
      metrics: { pointsAfter: balance },
      data: { balance },
    };
  },
};
