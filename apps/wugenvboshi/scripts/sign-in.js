'use strict';

/**
 * 五个女博士（微信小程序，有赞店铺）每日签到。
 *
 * 迁移自青龙脚本 mini-program/wugenvboshi.js，流程复用有赞公共模块 youzan.js：
 *   - adapter.getCode 取 code（appid wx271704a01704744b）
 *   - POST /wscshop/weapp/authorize.json 用 code 换 accessToken/sessionId
 *   - GET  /wscump/integral/user_points.json 看积分
 *   - GET  /wscump/checkin/show_checkin_page_v2.json 取签到活动
 *   - GET  /wscump/checkin/checkinV2.json?checkinId=... 签到
 *
 * 有赞接口统一 code=0 成功，查询参数带 app_id、kdt_id、access_token。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { runYouzanCheckin } = require('./youzan');

const CONFIG = {
  name: 'wugenvboshi',
  appId: 'wx271704a01704744b',
  kdtId: '44519665',
  userVersion: '2.228.701',
  refererVersion: '142',
};

const RULES_TEXT = '每日签到得积分，可在五个女博士有赞店铺兑换优惠券/商品，具体以小程序页面为准';

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const result = await runYouzanCheckin(adapter, CONFIG);

    const balance =
      typeof result.pointsAfter === 'number'
        ? result.pointsAfter
        : result.pointsBefore;
    const hasBalance = typeof balance === 'number';

    if (hasBalance) {
      await ctx.points.sync({
        balance,
        estimated: false,
        rulesText: RULES_TEXT,
      });
    }

    if (result.ok) {
      ctx.log.info(result.message);
    } else {
      ctx.log.warn(result.message);
    }

    const metrics = {};
    if (typeof result.pointsBefore === 'number') {
      metrics.pointsBefore = result.pointsBefore;
    }
    if (typeof result.pointsAfter === 'number') {
      metrics.pointsAfter = result.pointsAfter;
    }
    if (
      typeof result.pointsBefore === 'number' &&
      typeof result.pointsAfter === 'number' &&
      result.pointsAfter >= result.pointsBefore
    ) {
      metrics.earned = result.pointsAfter - result.pointsBefore;
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: Object.keys(metrics).length ? metrics : undefined,
      data: hasBalance ? { balance } : undefined,
    };
  },
};
