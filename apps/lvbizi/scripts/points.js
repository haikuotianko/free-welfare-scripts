'use strict';

/**
 * 绿鼻子积分查询。
 *
 * 解包接口：GET /wscump/integral/user_points.json（有赞）
 * 积分字段：data.current_points / real_points / total_points
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { runYouzanPoints } = require('./youzan');

const CONFIG = {
  name: 'lvbizi',
  appId: 'wxb5e0776d46610093',
  kdtId: '106449142',
  userVersion: '2.240.2',
  refererVersion: '181',
};

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const result = await runYouzanPoints(adapter, CONFIG);

    await ctx.points.sync({
      balance: result.balance,
      estimated: false,
      rulesText: '每日签到得积分，可在绿鼻子有赞店铺兑换优惠券/商品，具体以小程序页面为准',
    });

    return {
      ok: true,
      message: '当前积分 ' + result.balance,
      metrics: { pointsAfter: result.balance },
      data: { balance: result.balance },
    };
  },
};
