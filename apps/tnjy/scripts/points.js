'use strict';

/**
 * 天牛旧衣回收环保币查询。
 *
 * 解包接口：POST /api/Person/index（表单 + token）
 * 积分字段：data.userInfo.score
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { TnjyTask, TokenExpiredError } = require('./sign-in');

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function readBalance(result) {
  const data = result && result.data && typeof result.data === 'object'
    ? result.data
    : {};
  const user = data.userInfo && typeof data.userInfo === 'object'
    ? data.userInfo
    : data;
  const value =
    user.score ??
    user.integral ??
    user.coin ??
    user.bean ??
    user.balance ??
    data.score;
  return numeric(value);
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new TnjyTask(adapter);

    const cache = await adapter.cacheGet('auth', {});
    if (cache && cache.token) {
      task.token = String(cache.token);
      ctx.log.info('使用缓存 token');
      if (!(await task.checkToken())) {
        ctx.log.warn('缓存 token 失效，重新登录');
        task.token = '';
      }
    }

    let result;
    try {
      if (!task.token) await task.login();
      result = await task.postForm('/api/Person/index', {}, task.token);
    } catch (error) {
      const message = String(error.message || '');
      if (!/token|登录|验证失败|9999|401|403|过期|失效/i.test(message)) {
        throw error;
      }
      ctx.log.warn('token 失效，重新登录后重试一次');
      task.token = '';
      await task.login();
      result = await task.postForm('/api/Person/index', {}, task.token);
    }

    const balance = readBalance(result);
    if (balance === null) {
      const data = result && result.data && typeof result.data === 'object'
        ? result.data
        : {};
      const user = data.userInfo && typeof data.userInfo === 'object'
        ? data.userInfo
        : data;
      ctx.log.warn(
        '响应字段：' +
          Object.keys(data).join(',') +
          ' / userInfo: ' +
          Object.keys(user).join(','),
      );
      throw ctx.businessError('points_missing', '个人中心未返回环保币字段');
    }

    await ctx.points.sync({
      balance,
      estimated: false,
      rulesText: '签到、回收和活动获得环保币，具体以天牛旧衣回收小程序页面为准',
    });

    return {
      ok: true,
      message: '当前环保币 ' + balance,
      metrics: { pointsAfter: balance },
      data: { balance },
    };
  },
  __test: { readBalance },
};
