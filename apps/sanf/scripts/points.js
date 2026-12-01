const { withSession, getPoint } = require('./common');

function expiryDate(value) {
  if (!value) return null;
  const text = String(value).trim();
  if (/^\d{4}$/.test(text)) return `${text}-12-31T23:59:59+08:00`;
  const chinese = text.match(/^(\d{4})年(\d{1,2})月(\d{1,2})日$/);
  if (chinese) {
    const month = chinese[2].padStart(2, '0');
    const day = chinese[3].padStart(2, '0');
    return `${chinese[1]}-${month}-${day}T23:59:59+08:00`;
  }
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

module.exports = {
  async run(ctx) {
    return withSession(ctx, async (session) => {
      const data = await getPoint(ctx, session);
      const balance = Number(data.restMoney || 0);
      const expiringAmount = Number(data.historyPoint || 0);
      const nextExpiryAt = expiryDate(data.nextYear);

      const snapshot = await ctx.points.sync({
        balance,
        expiringAmount,
        ...(nextExpiryAt ? { nextExpiryAt } : {}),
        rulesText: '消费 1 元 = 1 福币；福币年末过期',
        estimated: false,
      });

      return {
        ok: true,
        message: `当前福币 ${balance}${expiringAmount ? `，即将过期 ${expiringAmount}` : ''}`,
        data: {
          balance,
          expiringAmount,
          nextYear: data.nextYear ?? null,
          historyPoint: data.historyPoint ?? null,
        },
        metrics: { pointsAfter: snapshot.balance },
      };
    });
  },
};
