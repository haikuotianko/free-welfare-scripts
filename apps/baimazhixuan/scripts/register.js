'use strict';

/**
 * 白马智选注册（表单 + 手机号授权）。
 *
 * 解包确认（wx51f8cb2a7578f42f，pages/register/register_new）：
 *   - 注册地址：POST https://min.51afa.com/module/integralApi/register.html?userId=0&tid=0
 *   - 必填：会员类型 type（wholesale/supplier/seller/staff）、微信手机号授权
 *   - 可选：purchaser_type（1服装/2箱包/3配饰，逗号分隔）、invite、area、address
 *   - 请求体还带 wx.login code 和 phone_code（或 encryptedData/iv）
 *
 * 表单：会员类型缺失时抛 manualRequired + formSchema，由平台的 ActionFormModal 收集后
 * 通过 ctx.input 传回。常用数据优先读应用环境变量，例如 member_type / purchaser_type。
 * 微信昵称/头像通过 YYB operateWxData(webapi_getuserinfo) 获取，作为资料兜底。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { BaimaTask, SessionExpiredError } = require('./sign-in');

const MINI_APP_ID = 'wx51f8cb2a7578f42f';
const EP_REGISTER = '/register.html?userId=0&tid=0';
const DEFAULT_PURCHASER_TYPE = '1,2,3';

const MEMBER_TYPES = [
  { label: '拿货', value: 'wholesale', aliases: ['wholesale', '拿货', '批发'] },
  { label: '供货', value: 'supplier', aliases: ['supplier', '供货'] },
  { label: '自穿', value: 'seller', aliases: ['seller', '自穿'] },
  { label: '其他', value: 'staff', aliases: ['staff', '其他'] },
];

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
      (result && result.status) ||
      JSON.stringify(result || {}).slice(0, 200),
  );
}

function isOk(result) {
  return (
    Number(result && result.status) === 1 ||
    Number(result && result.status) === 200 ||
    (result && result.status === true) ||
    Number(result && result.code) === 0 ||
    Number(result && result.code) === 200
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

function memberTypeOf(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  const lower = text.toLowerCase();
  return (
    MEMBER_TYPES.find(
      (item) => item.value === lower || item.label === text || item.aliases.includes(text) || item.aliases.includes(lower),
    ) || null
  );
}

function registrationFormSchema(defaultType) {
  return [
    {
      key: 'memberType',
      label: '会员类型',
      type: 'select',
      required: true,
      options: MEMBER_TYPES.map((item) => item.label),
      defaultValue: defaultType ? defaultType.label : '拿货',
      note: '拿货=wholesale，供货=supplier，自穿=seller，其他=staff',
    },
  ];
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
    code: firstString(auth.code, auth.authCode, auth.phoneCode, raw.code, data.code, nestedRaw.code),
    encryptedData: firstString(
      auth.encryptedData,
      raw.encryptedData,
      data.encryptedData,
      nestedRaw.encryptedData,
    ),
    iv: firstString(auth.iv, raw.iv, data.iv, nestedRaw.iv),
    phoneNumber: firstString(
      auth.phone,
      auth.purePhoneNumber,
      data.mobile,
      data.phone,
      nestedRaw.phone,
    ),
  };
}

module.exports = {
  async run(ctx) {
    const env = ctx.env;
    const input = ctx.input || {};

    // 1) 会员类型：表单输入优先，其次应用环境变量。
    const requestedType = firstString(input.memberType, env.get('member_type'), env.get('memberType'));
    const memberType = memberTypeOf(requestedType);
    if (!memberType) {
      throw ctx.manualRequired('请选择会员类型后继续注册', {
        details: {
          action: 'register',
          formSchema: registrationFormSchema(memberTypeOf(env.get('member_type'))),
        },
      });
    }

    const adapter = createLegacyAdapter(ctx);
    const task = new BaimaTask(adapter);

    try {
      // 已注册账号 login 会返回 token；未注册返回 43000。
      try {
        await task.login();
        return {
          ok: true,
          message: '账号已注册，无需重复注册',
          data: { phone: null, nickName: null, avatarUrl: null },
        };
      } catch (error) {
        if (!/未注册|用户不存在|43000/.test(String((error && error.message) || error))) throw error;
      }

      // 2) 微信资料（昵称/头像）作为兜底，不强制。
      const profile = await yybProfile(ctx);
      if (profile.nickName || profile.avatarUrl) {
        ctx.log.info(
          '已获取微信资料：' +
            (profile.nickName || '未返回昵称') +
            (profile.avatarUrl ? '，含头像' : ''),
        );
      }

      // 3) 手机号授权。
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
      if (!phone.code && (!phone.encryptedData || !phone.iv)) {
        throw new RegistrationError('YYB 未返回手机号授权 code 或 encryptedData/iv', {
          action: 'register',
          step: 'getPhoneAuth',
          resultKeys: auth && typeof auth === 'object' ? Object.keys(auth) : [],
        });
      }

      // 4) wx.login code；注册接口同时要 code 和 phone_code。
      const wxCode = await task.a.getCode({ appId: MINI_APP_ID });

      const purchaserType = firstString(
        input.purchaserType,
        env.get('purchaser_type'),
        env.get('purchaserType'),
        DEFAULT_PURCHASER_TYPE,
      )
        .split(',')
        .map((value) => value.trim())
        .filter((value) => ['1', '2', '3'].includes(value))
        .join(',');

      const payload = {
        code: wxCode,
        type: memberType.value,
        area: firstString(input.area, env.get('area')),
        address: firstString(input.address, env.get('address')),
        from: firstString(input.from, env.get('from')),
        coupon_id: 0,
        purchaser_type: purchaserType,
        invite: firstString(input.inviteCode, env.get('invite_code')),
      };
      if (phone.code) payload.phone_code = phone.code;
      if (phone.encryptedData && phone.iv) {
        payload.encryptedData = phone.encryptedData;
        payload.iv = phone.iv;
      }

      // 5) 提交注册。
      let result;
      try {
        result = await task.request(EP_REGISTER, payload);
      } catch (error) {
        throw new RegistrationError('注册请求失败：' + (error.message || error), {
          action: 'register',
          step: 'register',
        });
      }
      if (!isOk(result)) {
        throw new RegistrationError('注册失败：' + messageOf(result), {
          action: 'register',
          step: 'register',
          status: result && result.status,
        });
      }

      const data = (result && result.data) || {};
      const user = (data.userInfo || data.user || {}) || {};
      if (data.token) {
        task.token = String(data.token);
        await task.saveCache();
      }

      return {
        ok: true,
        message: '注册成功',
        data: {
          phone: maskPhone(firstString(phone.phoneNumber, data.phone, user.mobile)),
          nickName: firstString(user.nickName, user.nickname, profile.nickName),
          avatarUrl: firstString(user.avatarUrl, profile.avatarUrl),
          memberType: memberType.value,
          memberTypeLabel: memberType.label,
          purchaserType: purchaserType || null,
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
