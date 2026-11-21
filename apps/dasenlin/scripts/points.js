'use strict';

/**
 * 大参林会员积分查询。
 *
 * 解包接口：GET /member-center/entrance/getUserInfo（phone + mini_token）
 * 积分字段：data.crmMemberInfo.integral
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const {
  DasenlinTask,
  TokenExpiredError,
  isSuccess,
} = require('./sign-in');

function readMember(result) {
  const body = result && typeof result === 'object' ? result : {};
  const data = body.data && typeof body.data === 'object' ? body.data : {};
  const nested =
    data.data && typeof data.data === 'object' ? data.data : {};
  return data.crmMemberInfo || nested.crmMemberInfo || data || {};
}

function readIntegral(member) {
  const value =
    member && (member.integral ?? member.point ?? member.points ?? member.score);
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

async function queryMember(task) {
  if (!task.phone) return null;
  const result = await task.request({
    path: '/member-center/entrance/getUserInfo',
    query: { phone: task.phone },
    token: task.token,
  });
  if (!isSuccess(result)) {
    if (
      Number(result.status) === 300 ||
      /请登录|token|登录|失效/i.test(result.message || '')
    ) {
      throw new TokenExpiredError(result.message || 'token 失效');
    }
    throw new Error(result.message || '会员信息查询失败');
  }
  return readMember(result);
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new DasenlinTask(adapter);

    const cached = await adapter.cacheGet('auth', {});
    if (cached && cached.token) {
      task.token = String(cached.token);
      task.phone = String(cached.phone || '');
      ctx.log.info('使用缓存 token');
    }

    let member = null;
    async function execute() {
      if (!task.token) await task.login();
      const remote = await queryMember(task);
      return remote || task.member || {};
    }

    try {
      member = await execute();
    } catch (error) {
      if (!(error instanceof TokenExpiredError)) throw error;
      ctx.log.warn('token 失效，重新登录');
      task.token = '';
      task.phone = '';
      await task.login();
      member = task.member || (await queryMember(task)) || {};
    }

    const balance = readIntegral(member);
    if (balance === null) {
      ctx.log.warn(
        '会员字段：' + Object.keys(member || {}).slice(0, 30).join(','),
      );
      throw ctx.businessError('points_missing', '会员信息未返回积分子段');
    }

    await ctx.points.sync({
      balance,
      estimated: false,
      rulesText: '签到、消费和会员活动获得积分，具体以大参林会员小程序页面为准',
    });

    return {
      ok: true,
      message: '当前积分 ' + balance,
      metrics: { pointsAfter: balance },
      data: {
        balance,
        name: member.name || '',
        tier: member.tier || '',
      },
    };
  },
  __test: { readMember, readIntegral },
};
