const { withSession, request, getPoint } = require('./common');

function parseArgs(ctx) {
  const args = String(ctx.run.script.args || '')
    .split(/\s+/)
    .filter(Boolean);
  return {
    giftId: args.find((item) => !item.startsWith('--')) || '',
    confirm: args.includes('--confirm'),
  };
}

function serverHour(value) {
  if (!value) return new Date().getHours();
  const date = new Date(String(value).replace(/-/g, '/'));
  return Number.isNaN(date.getTime()) ? new Date().getHours() : date.getHours();
}

module.exports = {
  async run(ctx) {
    const { giftId, confirm } = parseArgs(ctx);
    if (!giftId) {
      throw ctx.manualRequired(
        '请在脚本参数填写 giftId，例如：C7885。确认兑换时追加 --confirm',
      );
    }

    return withSession(ctx, async (session) => {
      const list = await request(
        ctx,
        session,
        'GET',
        'ms-sanfu-wechat-coupon/coupon/listPointExchangeCouponNew',
        {
          query: {
            sid: session.sid,
            shoId: session.qwShoId || 'GZW',
            todayHour: 10,
            tomorrowHour: 10,
          },
        },
      );
      const item = (Array.isArray(list.data) ? list.data : []).find(
        (entry) => String(entry.giftId) === giftId,
      );
      if (!item) {
        throw ctx.businessError('product_not_found', `没有找到商品/券：${giftId}`);
      }

      const point = await getPoint(ctx, session);
      const balance = Number(point.restMoney || 0);
      const price = Number(item.giftPrice || 0);
      const hours = String(item.hourList || '')
        .split(',')
        .filter(Boolean)
        .map(Number);
      const currentHour = serverHour(item.serverTime);
      const preflight = {
        giftId,
        name: item.couponTypeName || item.giftDesc,
        pointsCost: price,
        balance,
        affordable: balance >= price,
        statusId: item.statusId,
        stock: item.allCount ?? item.unsendCount ?? null,
        hourList: item.hourList ?? '',
        currentHour,
        inTimeWindow: hours.length === 0 || hours.includes(currentHour),
      };

      if (!confirm) {
        return {
          ok: true,
          message: `预检：${preflight.name} 需要 ${price} 福币，当前 ${balance}${
            balance < price ? '（余额不足）' : ''
          }；未提交兑换`,
          data: preflight,
        };
      }

      if (Number(item.statusId) !== 2) {
        throw ctx.businessError('product_unavailable', '商品当前不可兑换');
      }
      if (!preflight.inTimeWindow) {
        throw ctx.businessError('not_in_time_window', '当前不在可兑换时间段');
      }
      if (preflight.stock !== null && Number(preflight.stock) <= 0) {
        throw ctx.businessError('sold_out', '商品库存不足');
      }
      if (balance < price) {
        throw ctx.businessError(
          'insufficient_points',
          `福币不足：需要 ${price}，当前 ${balance}`,
        );
      }

      const result = await request(
        ctx,
        session,
        'POST',
        'ms-sanfu-wechat-coupon/coupon/usePointExchangeCoupon',
        {
          json: {
            sid: session.sid,
            giftId,
            shoId: session.qwShoId || 'GZW',
          },
        },
      );
      if (result.data === 'completeMsg') {
        throw ctx.manualRequired('兑换前需要先完善会员信息');
      }

      const after = await getPoint(ctx, session);
      const pointsAfter = Number(after.restMoney || 0);
      await ctx.points.sync({
        balance: pointsAfter,
        expiringAmount: Number(after.historyPoint || 0),
        estimated: false,
      });
      await ctx.orders.record({
        capability: 'redeem',
        productExternalId: giftId,
        quantity: 1,
        pointsCost: price,
        status: 'success',
        message: `兑换 ${preflight.name}`,
        raw: result,
      });

      return {
        ok: true,
        message: `兑换成功：${preflight.name}`,
        data: {
          giftId,
          name: preflight.name,
          pointsCost: price,
          pointsAfter,
          result: result.data,
        },
        metrics: { spent: price, pointsAfter },
      };
    });
  },
};
