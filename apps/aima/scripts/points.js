'use strict';

/**
 * 爱玛会员俱乐部积分查询。
 *
 * 解包接口：GET /aima/wxclient/member/IndexInfo
 * 积分字段：content.vipMemberPointDTO.pointValue
 */

const { createAima } = require('./common');

function readPoint(content) {
  const data = content && typeof content === 'object' ? content : {};
  const member = data.vipMemberPointDTO || data.vipMemberPoint || {};
  const direct = member.pointValue ?? member.point ?? member.points;
  if (direct !== undefined && direct !== null && Number.isFinite(Number(direct))) {
    return Number(direct);
  }
  const fallback = data.pointValue ?? data.point ?? data.points;
  return Number.isFinite(Number(fallback)) ? Number(fallback) : null;
}

module.exports = {
  async run(ctx) {
    const aima = createAima(ctx);
    await aima.ensureToken();
    const response = await aima.request('member/IndexInfo');
    if (response.status !== 200 || response.data.code !== 200) {
      throw new Error('读取会员信息失败：HTTP ' + response.status);
    }

    const content = response.data.content || {};
    const balance = readPoint(content);
    if (balance === null) {
      throw ctx.businessError('points_missing', '会员信息未返回积分字段');
    }

    await ctx.points.sync({
      balance,
      estimated: false,
      rulesText: '签到和会员任务获得积分，具体以爱玛会员俱乐部小程序页面为准',
    });

    return {
      ok: true,
      message: '当前积分 ' + balance,
      metrics: { pointsAfter: balance },
      data: {
        balance,
        nickname: content.nickname || content.nickName || '',
        level: content.memberLevelName || content.levelName || '',
      },
    };
  },
};
