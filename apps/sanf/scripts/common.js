const BASE = 'https://crm.sanfu.com';
const APP_ID = 'wxfe13a2a5df88b058';
const LOGIN_PATH = 'ms-sanfu-wechat-customer-core/customer/core/wxMiniAppLogin';

function url(path) {
  return `${BASE}/${String(path).replace(/^\/+/, '')}`;
}

function isExpired(session) {
  if (!session?.sid) return true;
  if (!session.expiresAt) return false;
  return Date.parse(session.expiresAt) <= Date.now();
}

function authHeaders(session) {
  return {
    'Sf-Authorization': session.sid,
    cusId: session.curCusId || '',
    'Content-Type': 'application/json',
  };
}

function parsePayload(response) {
  if (response.data !== undefined) return response.data;
  if (response.text) {
    try {
      return JSON.parse(response.text);
    } catch {
      return null;
    }
  }
  return null;
}

function assertBusiness(ctx, response, payload) {
  if (!response.ok) {
    throw ctx.businessError('crm_http_error', `三福接口 HTTP ${response.status}`, {
      retryable: response.status >= 500,
    });
  }
  if (!payload) {
    throw ctx.businessError('crm_invalid_response', '三福接口返回不是 JSON');
  }
  if (payload.success === false || (payload.code !== undefined && payload.code !== 0 && payload.code !== 200)) {
    const message = payload.msg || payload.message || '三福接口失败';
    if (payload.code === 40301 || /登录|失效/.test(message)) {
      throw ctx.authExpired(message);
    }
    throw ctx.businessError(String(payload.code ?? 'crm_business_error'), message);
  }
}

async function login(ctx) {
  const code = await ctx.yyb.getCode({ appId: APP_ID });
  const payload = await ctx.http.postJson(
    url(LOGIN_PATH),
    {
      code,
      appid: APP_ID,
      shoId: '',
      userId: '',
      sourceWxsceneid: 1027,
      sourceUrl: 'pages/ucenter_index/ucenter_index',
    },
    { timeoutMs: 20000, retry: { retries: 2, retryOnStatus: [429, 500, 502, 503, 504] } },
  );
  if (payload?.success === false || (payload?.code !== undefined && payload.code !== 200 && payload.code !== 0)) {
    throw ctx.businessError(
      'login_failed',
      payload?.msg || payload?.message || '三福登录失败',
    );
  }
  const data = payload?.data;
  if (!data?.sid) {
    throw ctx.businessError('login_failed', '三福登录未返回 sid');
  }
  const session = {
    sid: data.sid,
    curCusId: data.curCusId || '',
    openid: data.openid || '',
    unionid: data.unionid || '',
    qwShoId: data.qwShoId || '',
    expiresAt: new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString(),
  };
  await ctx.account.session.save(session, session.expiresAt);
  ctx.log.info('三福登录成功', { hasCusId: Boolean(session.curCusId) });
  return session;
}

async function ensureSession(ctx) {
  const cached = await ctx.account.session.get();
  if (cached?.sid && !isExpired(cached)) return cached;
  if (cached?.sid) ctx.log.info('三福会话已过期，重新登录');
  return login(ctx);
}

async function request(ctx, session, method, path, options = {}) {
  const response = await ctx.http.request({
    method,
    url: url(path),
    headers: { ...authHeaders(session), ...(options.headers || {}) },
    query: options.query,
    json: options.json,
    timeoutMs: options.timeoutMs ?? 15000,
    retry: { retries: 2, retryOnStatus: [429, 500, 502, 503, 504] },
    ...(options.responseType ? { responseType: options.responseType } : {}),
  });
  const payload = parsePayload(response);
  assertBusiness(ctx, response, payload);
  return payload;
}

async function withSession(ctx, callback) {
  let session = await ensureSession(ctx);
  try {
    return await callback(session);
  } catch (error) {
    if (error && error.code === 'auth_expired') {
      ctx.log.warn('三福会话失效，清空后重试一次');
      await ctx.account.session.clear();
      session = await login(ctx);
      return callback(session);
    }
    throw error;
  }
}

async function getPoint(ctx, session) {
  const payload = await request(ctx, session, 'GET', 'ms-sanfu-wechat-customer/customer/getPoint', {
    query: { sid: session.sid },
  });
  return payload.data || {};
}

module.exports = {
  BASE,
  APP_ID,
  url,
  login,
  ensureSession,
  withSession,
  request,
  getPoint,
};
