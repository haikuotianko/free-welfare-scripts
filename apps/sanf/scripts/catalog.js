const { request } = require('./common');

function cleanText(value) {
  return String(value || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/\r/g, '')
    .trim();
}

function fullDate(value, endOfDay) {
  if (!value) return null;
  const text = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    return `${text}T${endOfDay ? '23:59:59' : '00:00:00'}+08:00`;
  }
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function mapProduct(item) {
  const name =
    item.couponTypeName ||
    cleanText(item.giftDesc).split('\n')[0] ||
    `三福商品 ${item.giftId}`;
  const stock =
    typeof item.allCount === 'number'
      ? item.allCount
      : typeof item.unsendCount === 'number'
        ? item.unsendCount
        : null;
  return {
    externalId: String(item.giftId),
    name,
    description: cleanText(item.giftDesc || item.couponMemo),
    imageUrl: item.showPicUrl || null,
    pointsCost: Number(item.giftPrice || 0),
    cashCost: null,
    stock,
    status: Number(item.statusId) === 2 ? 'on_sale' : 'off_shelf',
    limitPerUser:
      typeof item.dayCusLimitCnt === 'number' ? item.dayCusLimitCnt : null,
    startAt: fullDate(item.giftBeginDate || item.couponBeginDate, false),
    endAt: fullDate(item.giftEndDate || item.couponEndDate, true),
    raw: item,
  };
}

async function fetchCoupons(ctx, session) {
  const result = await request(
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
  return Array.isArray(result.data) ? result.data : [];
}

async function syncCatalog(ctx, session, kind) {
  const items = await fetchCoupons(ctx, session);
  const products = items.filter((item) => item && item.giftId).map(mapProduct);
  if (products.length > 0) {
    if (kind === 'grab') await ctx.grab.sync(products);
    else await ctx.products.sync(products);
  }
  return {
    count: products.length,
    sample: products.slice(0, 3).map((item) => ({
      id: item.externalId,
      name: item.name,
      points: item.pointsCost,
      stock: item.stock,
    })),
  };
}

module.exports = {
  fetchCoupons,
  mapProduct,
  syncCatalog,
};
