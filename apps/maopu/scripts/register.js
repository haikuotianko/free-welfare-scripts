'use strict';

/**
 * 毛铺草本荟（毛铺草本酒）注册。
 *
 * 解包确认的注册/补资料接口（wxefd0fe341e06b815）：
 *   - POST /api/FlanUser/mobileUpdateByCode  { code }  微信手机号授权 code 换手机号
 *   - POST /api/FlanUser/drakCheck3UserinfoDetails      查询待完善的会员资料
 *   - POST /api/FlanUser/drakCheck3UserinfoCreate       提交姓名/性别/生日/手机号等资料
 *
 * 流程：静默登录 -> 手机号授权 -> 绑定手机号 -> 校验签到状态；
 * 若仍返回 -1000（需完善个人信息），补默认资料（生日 2000-01-01、性别男）后再校验。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const {
  MaopuTask,
  SessionExpiredError,
} = require('./sign-in');

const MINI_APP_ID = 'wxefd0fe341e06b815';
const EP_BIND_MOBILE = '/api/FlanUser/mobileUpdateByCode';
const EP_PROFILE_DETAILS = '/api/FlanUser/drakCheck3UserinfoDetails';
const EP_PROFILE_CREATE = '/api/FlanUser/drakCheck3UserinfoCreate';
const EP_STATE = '/api/FlanSignInDaily/mains';
const NEED_PROFILE = -1000;
const DEFAULT_NAME = '微信用户';
const DEFAULT_GENDER = 1;
const DEFAULT_BIRTHDAY = '2000-01-01';
const DEFAULT_AVATAR =
  'https://jj-jhh.oss-cn-shanghai.aliyuncs.com/b1e3841a602caff5cd25480b5a4b6a8f.png';

class RegistrationError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RegistrationError';
    this.details = details || {};
  }
}

function isOk(result) {
  return Boolean(result) && Number(result.code) === 0;
}

function messageOf(result) {
  return String(
    (result && (result.message || result.msg)) ||
      (result && result.code) ||
      JSON.stringify(result || {}).slice(0, 200),
  );
}

function maskPhone(phone) {
  return String(phone || '').replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');
}

function phoneCodeOf(auth) {
  if (!auth || typeof auth !== 'object') return '';
  const raw = auth.raw && typeof auth.raw === 'object' ? auth.raw : {};
  const result = auth.result && typeof auth.result === 'object' ? auth.result : {};
  let nested = auth.data;
  if (typeof nested === 'string') {
    try {
      nested = JSON.parse(nested);
    } catch (error) {
      nested = null;
    }
  }
  const nestedObject = nested && typeof nested === 'object' ? nested : {};
  const nestedRaw =
    nestedObject.raw && typeof nestedObject.raw === 'object' ? nestedObject.raw : {};

  return String(
    auth.code ||
      auth.authCode ||
      auth.phoneCode ||
      raw.code ||
      raw.phoneCode ||
      nestedObject.code ||
      nestedObject.phoneCode ||
      nestedRaw.code ||
      nestedRaw.phoneCode ||
      result.code ||
      result.phoneCode ||
      '',
  ).trim();
}

function profileBody(existing, mobile, avatarUrl) {
  const data = existing && typeof existing === 'object' ? existing : {};
  return {
    avatar: data.avatar || avatarUrl || DEFAULT_AVATAR,
    fullName: data.fullName || '',
    name: data.name || DEFAULT_NAME,
    gender: Number(data.gender) || DEFAULT_GENDER,
    birthday: data.birthday || DEFAULT_BIRTHDAY,
    mobile: data.mobile || mobile,
    address: data.address || '',
    provinces: data.provinces || '',
    citys: data.citys || '',
    countys: data.countys || '',
  };
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new MaopuTask(adapter);

    try {
      // 注册是一次性动作，直接重新登录拿最新 token。
      await task.login();

      const before = await task.request(EP_STATE, { body: {} });
      if (isOk(before)) {
        const data = before.data || {};
        const existingPhone =
          (data.user && (data.user.mobile || data.user.phone)) || '';
        return {
          ok: true,
          message: '账号已注册，无需重复注册',
          data: {
            phone: existingPhone ? maskPhone(existingPhone) : null,
            nickName: task.name || null,
            points:
              data.user && data.user.point !== undefined ? Number(data.user.point) : null,
          },
        };
      }
      if (Number(before && before.code) !== NEED_PROFILE) {
        const message = messageOf(before);
        if (/登录|token|未授权|未登录|失效|过期/i.test(message) || Number(before && before.code) === 401) {
          throw new SessionExpiredError(message);
        }
        ctx.log.warn('注册前状态检查返回异常，继续尝试绑定手机号：' + message);
      }

      let auth = null;
      try {
        auth = await ctx.yyb.getPhoneAuth({ appId: MINI_APP_ID });
      } catch (error) {
        throw new RegistrationError('获取手机号授权失败：' + (error.message || error), {
          action: 'register',
          step: 'getPhoneAuth',
        });
      }
      if (!auth) {
        throw new RegistrationError('YYB 未返回手机号授权数据', {
          action: 'register',
          step: 'getPhoneAuth',
        });
      }

      const code = phoneCodeOf(auth);
      if (!code) {
        throw new RegistrationError('YYB 未返回手机号授权 code，无法调用 mobileUpdateByCode', {
          action: 'register',
          step: 'getPhoneAuth',
          resultKeys: Object.keys(auth),
        });
      }

      const bind = await task.request(EP_BIND_MOBILE, { body: { code } });
      if (!isOk(bind) || !bind.data || !bind.data.mobile) {
        throw new RegistrationError('手机号绑定失败：' + messageOf(bind), {
          action: 'register',
          step: 'mobileUpdateByCode',
          code: bind && bind.code,
        });
      }
      const mobile = String(bind.data.mobile);
      ctx.log.info('手机号绑定成功：' + maskPhone(mobile));

      let state = await task.request(EP_STATE, { body: {} });
      if (Number(state && state.code) === NEED_PROFILE) {
        ctx.log.info('签到接口提示需完善个人信息，补默认资料');

        const details = await task.request(EP_PROFILE_DETAILS, { body: {} });
        const existing = details && isOk(details) ? details.data || {} : {};
        const profile = profileBody(existing, mobile, ctx.account && ctx.account.avatarUrl);

        const created = await task.request(EP_PROFILE_CREATE, { body: profile });
        if (!isOk(created)) {
          throw new RegistrationError('完善个人资料失败：' + messageOf(created), {
            action: 'register',
            step: 'drakCheck3UserinfoCreate',
            code: created && created.code,
          });
        }
        ctx.log.info('个人资料提交成功');

        state = await task.request(EP_STATE, { body: {} });
      }

      if (!isOk(state)) {
        const message = messageOf(state);
        if (Number(state && state.code) === NEED_PROFILE) {
          throw new RegistrationError('手机号和资料已提交，但仍提示需完善个人信息：' + message, {
            action: 'register',
            step: 'verify',
            code: state && state.code,
          });
        }
        if (/登录|token|未授权|未登录|失效|过期/i.test(message) || Number(state && state.code) === 401) {
          throw new SessionExpiredError(message);
        }
        throw new RegistrationError('注册后校验失败：' + message, {
          action: 'register',
          step: 'verify',
          code: state && state.code,
        });
      }

      const data = state.data || {};
      return {
        ok: true,
        message: '注册成功',
        data: {
          phone: maskPhone(mobile),
          nickName: task.name || DEFAULT_NAME,
          points: data.user && data.user.point !== undefined ? Number(data.user.point) : null,
        },
      };
    } catch (error) {
      if (error instanceof RegistrationError) {
        throw ctx.manualRequired(error.message, {
          details: { action: 'register', ...(error.details || {}) },
        });
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }
  },
};
