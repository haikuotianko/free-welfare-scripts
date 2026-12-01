'use strict';

/**
 * 美孚臻享俱乐部注册（商城登录 + 手机号绑定）。
 *
 * 解包确认（wx46f9572cac706c22，plugins/login、components/u-authorized-iphone）：
 *   - POST /web/index.php?_mall_id=1&r=api/passport/login  form code -> access_token
 *   - POST /web/index.php?_mall_id=1&r=api/phone/binding  form { encryptedData, iv, code }
 *   - 绑定后用 api/kc/user/user-info / user-task 校验 ulp 会员状态
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const {
  MobilTask,
  RegisterRequiredError,
  SessionExpiredError,
  extractToken,
  isUlpUnregistered,
} = require('./sign-in');

const MINI_APP_ID = 'wx46f9572cac706c22';

class RegistrationError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RegistrationError';
    this.details = details || {};
  }
}

function messageOf(result) {
  return String(
    (result && (result.msg || result.message)) ||
      (result && result.code) ||
      JSON.stringify(result || {}).slice(0, 200),
  );
}

function maskPhone(phone) {
  return String(phone || '').replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');
}

function firstString(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && String(value).trim()) return String(value).trim();
  }
  return '';
}

function phoneAuthOf(auth) {
  if (!auth || typeof auth !== 'object') return {};
  const raw = auth.raw && typeof auth.raw === 'object' ? auth.raw : {};
  let nested = auth.data;
  if (typeof nested === 'string') {
    try {
      nested = JSON.parse(nested);
    } catch (error) {
      nested = null;
    }
  }
  const data = nested && typeof nested === 'object' ? nested : {};
  const nestedRaw = data.raw && typeof data.raw === 'object' ? data.raw : {};
  return {
    encryptedData: firstString(
      auth.encryptedData,
      raw.encryptedData,
      data.encryptedData,
      nestedRaw.encryptedData,
    ),
    iv: firstString(auth.iv, raw.iv, data.iv, nestedRaw.iv),
    phoneNumber: firstString(auth.phone, auth.purePhoneNumber, data.mobile, data.phone),
    code: firstString(auth.code, auth.authCode, auth.phoneCode, raw.code, data.code),
  };
}

async function yybProfile(ctx) {
  try {
    const response = await ctx.yyb.operateWxData({
      app_id: MINI_APP_ID,
      payload: {
        api_name: 'webapi_getuserinfo',
        data: {},
        env: 1,
        with_credentials: true,
      },
    });
    const result =
      response && typeof response === 'object'
        ? response.data?.result ?? response.result ?? response.data ?? null
        : null;
    let profile = result && result.data ? result.data : {};
    if (typeof profile === 'string') {
      try {
        profile = JSON.parse(profile);
      } catch (error) {
        profile = {};
      }
    }
    if (!profile || typeof profile !== 'object') return {};
    return {
      nickName: firstString(profile.nickName, profile.nickname, profile.name),
      avatarUrl: firstString(profile.avatarUrl, profile.avatar_url, profile.headimgurl),
      gender: firstString(profile.gender),
    };
  } catch (error) {
    ctx.log.warn('获取 YYB 微信资料失败：' + (error.message || error));
    return {};
  }
}

function splitName(nickName) {
  const text = String(nickName || '').trim();
  if (!text) return { lastName: '', firstName: '' };
  return { lastName: text.slice(0, 1), firstName: text.slice(1) };
}

function nameForm(lastName, firstName) {
  return [
    {
      key: 'lastName',
      label: '姓',
      type: 'text',
      required: true,
      defaultValue: lastName || '',
      note: '只能中文或英文',
    },
    {
      key: 'firstName',
      label: '名',
      type: 'text',
      required: true,
      defaultValue: firstName || '',
      note: '只能中文或英文',
    },
  ];
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new MobilTask(adapter);
    const input = ctx.input || {};
    const env = ctx.env;

    try {
      // 1) 商城登录；未入会时也可能返回 -9，但 access_token 仍可用。
      const loginCode = await task.a.getCode({ appId: MINI_APP_ID });
      const login = await task.request('api/passport/login', {
        method: 'POST',
        body: { code: loginCode },
        useToken: false,
      });
      const token = extractToken(login);
      if (!token) {
        throw new RegistrationError('商城登录未返回 access_token：' + messageOf(login), {
          action: 'register',
          step: 'login',
          code: login && login.code,
        });
      }
      task.token = String(token);
      ctx.log.info(
        '商城登录成功' + (isUlpUnregistered(login) ? '（尚未入会，继续绑定手机号）' : ''),
      );

      // 2) 先取 wx.login code，再拿手机号授权；两者必须处于同一会话。
      const bindCode = await task.a.getCode({ appId: MINI_APP_ID });
      let auth = null;
      try {
        auth = await ctx.yyb.getPhoneAuth({ appId: MINI_APP_ID });
      } catch (error) {
        throw new RegistrationError('获取手机号授权失败：' + (error.message || error), {
          action: 'register',
          step: 'getPhoneAuth',
        });
      }
      const phone = phoneAuthOf(auth);
      if (!phone.encryptedData || !phone.iv) {
        throw new RegistrationError('YYB 未返回手机号 encryptedData/iv', {
          action: 'register',
          step: 'getPhoneAuth',
          resultKeys: auth && typeof auth === 'object' ? Object.keys(auth) : [],
        });
      }

      // 3) 绑定手机号；code 与手机号授权使用同一 wx.login 会话。
      const bind = await task.request('api/phone/binding', {
        method: 'POST',
        body: {
          encryptedData: phone.encryptedData,
          iv: phone.iv,
          code: bindCode,
        },
      });
      if (Number(bind && bind.code) !== 0) {
        const bindMessage = messageOf(bind);
        if (!/已绑定|重复|已存在/.test(bindMessage)) {
          throw new RegistrationError('手机号绑定失败：' + bindMessage, {
            action: 'register',
            step: 'phoneBinding',
            code: bind && bind.code,
          });
        }
        ctx.log.info('手机号已绑定，继续完善会员资料');
      }
      const mobile = firstString(
        bind && bind.data && (bind.data.mobile || bind.data.phone),
        phone.phoneNumber,
      );
      ctx.log.info('手机号绑定成功：' + maskPhone(mobile));

      // 3.5) 绑定后重新登录，让服务端把 ULP 会员信息挂到新 token 上。
      const reloginCode = await task.a.getCode({ appId: MINI_APP_ID });
      const relogin = await task.request('api/passport/login', {
        method: 'POST',
        body: { code: reloginCode },
        useToken: false,
      });
      const reloginToken = extractToken(relogin);
      if (!reloginToken) {
        throw new RegistrationError('绑定手机号后重新登录失败：' + messageOf(relogin), {
          action: 'register',
          step: 'relogin',
          code: relogin && relogin.code,
        });
      }
      task.token = String(reloginToken);
      ctx.log.info('绑定后重新登录成功');

      // 4) 完善 ULP 会员资料（Improve 表单）：姓/名、性别、生日、头像。
      const profile = await yybProfile(ctx);
      const seed = splitName(profile.nickName);
      const lastName = firstString(input.lastName, env.get('last_name'), seed.lastName);
      const firstName = firstString(input.firstName, env.get('first_name'), seed.firstName);
      if (!lastName || !firstName) {
        throw ctx.manualRequired('请填写姓名后继续注册', {
          details: {
            action: 'register',
            formSchema: nameForm(lastName, firstName),
          },
        });
      }

      const genderText = firstString(input.gender, env.get('sex'), env.get('gender'), profile.gender);
      const gender = /女|2/.test(genderText) ? 2 : 1;
      const birthday = firstString(input.birthday, env.get('birthday'), '2000-01-01');
      const avatar = firstString(
        profile.avatarUrl,
        'https://kaytuneneimai.oss-cn-shanghai.aliyuncs.com/uploads/mall1/20230810/9f20ecd1f1d11c538580c61241e192b0.png',
      );

      const update = await task.request('api/kc/user/update-info', {
        method: 'POST',
        contentType: 'json',
        body: {
          address: firstString(input.address, env.get('address')),
          avatar,
          birthday,
          carItems: [],
          province: firstString(input.province, env.get('province')),
          city: firstString(input.city, env.get('city')),
          region: firstString(input.region, env.get('region')),
          firstName,
          lastName,
          gender,
        },
      });
      if (Number(update && update.code) !== 0) {
        throw new RegistrationError('完善会员资料失败：' + messageOf(update), {
          action: 'register',
          step: 'updateInfo',
          code: update && update.code,
        });
      }
      ctx.log.info('会员资料提交成功：' + lastName + firstName);

      // 5) 校验 ULP 会员状态。
      const info = await task.safeRequest('api/kc/user/user-info', { method: 'GET' });
      if (isUlpUnregistered(info)) {
        throw new RegistrationError('资料已提交，但会员接口仍返回未入会', {
          action: 'register',
          step: 'verify',
        });
      }
      if (Number(info && info.code) !== 0) {
        throw new RegistrationError('会员信息校验失败：' + messageOf(info), {
          action: 'register',
          step: 'verify',
          code: info && info.code,
        });
      }

      const data = (info && info.data) || {};
      const ulpUserId = Number(data.ulp_user_id || 0);
      if (!ulpUserId) {
        throw new RegistrationError('资料已提交，但未生成 ULP 会员 ID', {
          action: 'register',
          step: 'verify',
        });
      }

      const userTask = await task.safeRequest('api/kc/user/user-task', { method: 'GET' });
      const taskData = userTask && userTask.data && userTask.data.data;
      if (Number(taskData && taskData.need_improve_user_info) === 1) {
        throw new RegistrationError('资料已提交，但会员任务仍要求完善信息', {
          action: 'register',
          step: 'verify',
        });
      }

      await task.saveCache();
      return {
        ok: true,
        message: '注册成功',
        data: {
          phone: maskPhone(firstString(data.mobile, mobile)),
          ulpUserId,
          nickName: firstString(data.nickname, data.nick_name) || lastName + firstName,
        },
      };
    } catch (error) {
      if (error instanceof RegistrationError) {
        throw ctx.manualRequired(error.message, {
          details: { action: 'register', ...(error.details || {}) },
        });
      }
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired(error.message, { details: { action: 'register' } });
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }
  },
};
