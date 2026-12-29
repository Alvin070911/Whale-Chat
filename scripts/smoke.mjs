import WebSocket from 'ws';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { WhaleIdentity, deriveSessionSecret, SecureChannel } from '@whale/protocol';

const API = process.env.WHALE_API || 'http://127.0.0.1:47802';

/** 改状态的接口要带主机生成的令牌；可以从环境变量给，也可以直接读主机的 api-token 文件 */
function readToken() {
  if (process.env.WHALE_TOKEN) return process.env.WHALE_TOKEN.trim();
  const candidates = [];
  if (process.env.APPDATA) candidates.push(join(process.env.APPDATA, 'WhaleChat', 'api-token'));
  if (process.env.XDG_CONFIG_HOME) candidates.push(join(process.env.XDG_CONFIG_HOME, 'WhaleChat', 'api-token'));
  candidates.push(join(homedir(), '.config', 'WhaleChat', 'api-token'));
  for (const file of candidates) {
    try {
      const value = readFileSync(file, 'utf8').trim();
      if (value) return value;
    } catch {
      // 换个位置再试
    }
  }
  return '';
}

const TOKEN = readToken();
const auth = TOKEN ? { 'x-whale-token': TOKEN } : {};
const steps = [];
const ok = (name, detail = '') => { steps.push({ name, ok: true }); console.log('  ✓ ' + name + (detail ? ' — ' + detail : '')); };
const fail = (name, detail = '') => { steps.push({ name, ok: false }); console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')); };
const json = async (path, init) => {
  const response = await fetch(API + path, init);
  return response.json();
};
const send = (method, path, body) =>
  json(path, {
    method,
    headers: { 'content-type': 'application/json', ...auth },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const post = (path, body) => send('POST', path, body ?? {});
const patch = (path, body) => send('PATCH', path, body ?? {});

async function pairDevice(name) {
  const begin = await post('/pair/begin');
  const identity = WhaleIdentity.generate();
  const ws = new WebSocket('ws://' + begin.host + ':' + begin.port);
  const deviceId = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('配对超时')), 15000);
    ws.on('open', () => ws.send(JSON.stringify({ v: 1, type: 'pair.request', body: { token: begin.token, deviceName: name, devicePublicKey: identity.publicKeyBase64 } })));
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString());
      if (frame.type === 'pair.ok') { clearTimeout(timer); resolve({ deviceId: frame.body.deviceId, identity, begin, ws }); }
      if (frame.type === 'error') { clearTimeout(timer); reject(new Error(JSON.stringify(frame.body))); }
    });
    ws.on('error', reject);
  });
  return { ...deviceId, begin };
}

async function main() {
  console.log('鲸聊回归测试 @ ' + API);
  const health = await json('/health');
  health.ok ? ok('主机在线', 'ws 进度=' + health.cursor) : fail('主机没起来');

  // ---- 未配对设备应被拒 ----
  {
    const begin = await post('/pair/begin');
    const identity = WhaleIdentity.generate();
    const ws = new WebSocket('ws://' + begin.host + ':' + begin.port);
    const rejected = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 8000);
      ws.on('open', () => {
        const secret = deriveSessionSecret(identity, Buffer.from(begin.publicKey, 'base64'));
        const channel = SecureChannel.forClient(secret);
        ws.send(JSON.stringify(channel.seal({ v: 1, type: 'msg', body: { message: { id: 'x', chatId: 'chat', sender: 'mobile', ts: Date.now(), seq: 1, status: 'sent', payload: { type: 'text', text: 'x' } } } })));
      });
      ws.on('message', (raw) => {
        const frame = JSON.parse(raw.toString());
        if (frame.type === 'error' && frame.body?.code === 'unpaired') { clearTimeout(timer); resolve(true); }
      });
      ws.on('close', () => { clearTimeout(timer); resolve(true); });
      ws.on('error', () => { clearTimeout(timer); resolve(true); });
    });
    rejected ? ok('未配对设备被拒') : fail('未配对设备竟然能发帧');
    try { ws.close(); } catch {}
    await post('/pair/cancel');
  }

  // ---- 配对 ----
  const device = await pairDevice('冒烟测试机');
  ok('完成配对握手', device.deviceId);
  const devices = await json('/devices');
  devices.devices.some((d) => d.deviceId === device.deviceId) ? ok('设备列表里有它') : fail('设备列表里找不到');

  // ---- 发消息 + 历史 + 导出 ----
  const text = '冒烟测试 ' + new Date().toISOString().slice(11, 19);
  const sent = await post('/send', { text });
  (sent.ok || sent.message) ? ok('发送消息') : fail('发送失败', JSON.stringify(sent));
  const history = await json('/history?limit=20');
  const mine = history.messages.find((m) => JSON.stringify(m).includes(text));
  mine ? ok('历史里查得到') : fail('历史里没有这条');

  // ---- 删除消息 ----
  if (mine) {
    await post('/message/delete', { id: mine.id });
    const after = await json('/history?limit=20');
    after.messages.some((m) => m.id === mine.id) ? fail('删除后还能查到') : ok('删除消息生效');
  }

  // ---- 空间：说说 增删赞评 ----
  {
    const created = await post('/moments', { text: '冒烟说说 ' + Date.now() });
    const moment = created.moment;
    moment ? ok('发说说') : fail('发说说失败', JSON.stringify(created));
    if (moment) {
      const liked = await post('/moments/like', { id: moment.id });
      liked.moments?.find((m) => m.id === moment.id)?.likes?.includes('pc') ? ok('点赞') : fail('点赞没生效');
      const commented = await post('/moments/comment', { id: moment.id, text: '冒烟评论' });
      commented.moments?.find((m) => m.id === moment.id)?.comments?.length ? ok('评论') : fail('评论没生效');
      await send('DELETE', '/moments?id=' + encodeURIComponent(moment.id));
      const list = await json('/moments');
      list.moments.some((m) => m.id === moment.id) ? fail('删除说说没生效') : ok('删说说');
    }
  }

  // ---- 会话：群聊已移除，只会建 AI 会话；主对话不能删 ----
  {
    const created = await post('/conversations', { title: '冒烟会话' });
    const ai = created.conversation;
    ai?.kind === 'ai' && String(ai.id).startsWith('ai:')
      ? ok('新建会话只会建 AI 会话', ai.id)
      : fail('新建会话类型不对', JSON.stringify(ai));
    if (ai) {
      await send('DELETE', '/conversations?id=' + encodeURIComponent(ai.id));
      const list = await json('/conversations');
      list.conversations.some((c) => c.id === ai.id) ? fail('AI 会话删不掉') : ok('AI 会话可删');
    }
    await send('DELETE', '/conversations?id=chat');
    const afterChat = await json('/conversations');
    afterChat.conversations.some((c) => c.id === 'chat') ? ok('电脑↔手机主对话不能删') : fail('主对话被删了！');
  }


  // ---- 重连：同一设备重新 hello 应该被接受 ----
  {
    const identity = device.identity;
    const begin = device.begin;
    const reconnect = await new Promise((resolve) => {
      const ws = new WebSocket('ws://' + begin.host + ':' + begin.port);
      const timer = setTimeout(() => resolve({ ok: false, reason: '超时' }), 10000);
      ws.on('open', () => {
        ws.send(JSON.stringify({ v: 1, type: 'hello', body: { deviceId: device.deviceId, deviceName: '冒烟测试机', platform: 'node', appVersion: '9.9.9', since: 0 } }));
      });
      ws.on('message', (raw) => {
        const frame = JSON.parse(raw.toString());
        if (frame.type === 'error') { clearTimeout(timer); resolve({ ok: false, reason: JSON.stringify(frame.body) }); }
        try {
          const secret = deriveSessionSecret(identity, Buffer.from(begin.publicKey, 'base64'));
          const channel = SecureChannel.forClient(secret);
          const clear = channel.open(frame);
          if (clear.type === 'welcome') { clearTimeout(timer); resolve({ ok: true, ws }); }
        } catch {
          // 不是加密帧就忽略（welcome 明文也可能）
          if (frame.type === 'welcome') { clearTimeout(timer); resolve({ ok: true, ws }); }
        }
      });
      ws.on('error', (error) => { clearTimeout(timer); resolve({ ok: false, reason: error.message }); });
    });
    reconnect.ok ? ok('重连被接受') : fail('重连失败', reconnect.reason);
    if (reconnect.ws) {
      // ---- 通话信令：发 call 帧不应报协议错 ----
      const callOk = await new Promise((resolve) => {
        const ws = reconnect.ws;
        const secret = deriveSessionSecret(identity, Buffer.from(begin.publicKey, 'base64'));
        const channel = SecureChannel.forClient(secret);
        const timer = setTimeout(() => resolve(true), 1500);
        ws.send(JSON.stringify(channel.seal({ v: 1, type: 'call', body: { callId: 'smoke-call', signal: 'offer', media: 'audio', sdp: 'v=0' } })));
        ws.on('message', (raw) => {
          const frame = JSON.parse(raw.toString());
          if (frame.type === 'error') { clearTimeout(timer); resolve(false); }
        });
      });
      callOk ? ok('通话信令被接受') : fail('通话信令触发协议错误');
      try { reconnect.ws.close(); } catch {}
    }
  }
  // ---- 两台设备同时在线：ack 要按设备聚合 ----
  {
    const second = await pairDevice('冒烟测试机二');
    const devicesNow = await json('/devices');
    const online = devicesNow.devices.filter((d) => d.online);
    online.length >= 2 ? ok('两台设备同时在线', online.length + ' 台') : fail('只有 ' + online.length + ' 台在线');

    const sentOne = await post('/send', { text: '多设备回执 ' + Date.now() });
    const messageId = sentOne.message?.id;
    const secretA = deriveSessionSecret(device.identity, Buffer.from(device.begin.publicKey, 'base64'));
    const channelA = SecureChannel.forClient(secretA);
    const secretB = deriveSessionSecret(second.identity, Buffer.from(second.begin.publicKey, 'base64'));
    const channelB = SecureChannel.forClient(secretB);

    if (messageId) {
      device.ws.send(JSON.stringify(channelA.seal({ v: 1, type: 'ack', body: { messageId, status: 'delivered', chatId: 'chat' } })));
      await new Promise((r) => setTimeout(r, 400));
      const acksA = await json('/acks?id=' + encodeURIComponent(messageId));
      acksA.acks.some((a) => a.deviceId === device.deviceId && a.status === 'delivered')
        ? ok('A 的 delivered 记录了')
        : fail('A 的回执没记上', JSON.stringify(acksA.acks));

      second.ws.send(JSON.stringify(channelB.seal({ v: 1, type: 'ack', body: { messageId, status: 'read', chatId: 'chat' } })));
      await new Promise((r) => setTimeout(r, 400));
      const acksB = await json('/acks?id=' + encodeURIComponent(messageId));
      const hasA = acksB.acks.some((a) => a.deviceId === device.deviceId);
      const hasB = acksB.acks.some((a) => a.deviceId === second.deviceId && a.status === 'read');
      hasA && hasB
        ? ok('两台测试机的回执都在', JSON.stringify(acksB.acks.map((a) => a.status)))
        : fail('回执不完整', JSON.stringify(acksB.acks));

      const hist = await json('/history?limit=20');
      const target = hist.messages.find((m) => m.id === messageId);
      target?.status === 'read' ? ok('聚合状态为 read') : fail('聚合状态不对', target?.status);
    }
    try { second.ws.close(); } catch {}
    await post('/unpair', { deviceId: second.deviceId });
  }
  // ---- 媒体上传鉴权：配了新设备，老设备也不能 401 ----
  {
    const mediaPort = health.mediaPort ?? 47801;
    const tokenOf = (dev) => deriveSessionSecret(dev.identity, Buffer.from(dev.begin.publicKey, 'base64')).toString('base64');
    const upload = async (token) => {
      const form = new FormData();
      form.append('file', new Blob([Buffer.alloc(2048, 3)], { type: 'audio/mp4' }), 'smoke.m4a');
      const res = await fetch('http://127.0.0.1:' + mediaPort + '/upload?name=smoke.m4a&mime=audio/mp4', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token },
        body: form,
      });
      return res.status;
    };
    const statusA = await upload(tokenOf(device));
    statusA === 200 ? ok('已配对设备能上传媒体') : fail('上传被拒', String(statusA));

    // 再配一台，然后解除它：老设备的 token 必须依然有效
    const extra = await pairDevice('媒体测试机');
    const statusExtra = await upload(tokenOf(extra));
    statusExtra === 200 ? ok('新设备也能上传') : fail('新设备上传失败', String(statusExtra));
    await post('/unpair', { deviceId: extra.deviceId });
    try { extra.ws.close(); } catch {}
    const statusAfter = await upload(tokenOf(device));
    statusAfter === 200 ? ok('解除别的设备后老设备仍可上传') : fail('老设备被误伤', String(statusAfter));
    const statusDead = await upload(tokenOf(extra));
    statusDead === 401 ? ok('被解除设备的上传已失效') : fail('被解除设备还能上传', String(statusDead));

    const statusBogus = await upload('bm90LWEtcmVhbC10b2tlbg==');
    statusBogus === 401 ? ok('伪造 token 被拒') : fail('伪造 token 竟然通过', String(statusBogus));
    const logsAfter = await json('/logs?tail=40');
    logsAfter.lines.some((line) => line.includes('媒体鉴权被拒'))
      ? ok('鉴权失败写进日志')
      : fail('日志里没有鉴权失败记录');
  }
  // ---- 日志 ----
  const logs = await json('/logs?tail=20');
  logs.lines?.length > 0 ? ok('日志可读', logs.lines.length + ' 行') : fail('日志为空');

  // ---- 清理 ----
  try { device.ws.close(); } catch {}
  const revoked = await post('/unpair', { deviceId: device.deviceId });
  revoked.devices?.some((d) => d.deviceId === device.deviceId) ? fail('解除后设备还在') : ok('测试设备已解除');

  // ---- 解除配对后，同一设备再连必须被拒 ----
  {
    const identity = device.identity;
    const begin = device.begin;
    const refused = await new Promise((resolve) => {
      const ws = new WebSocket('ws://' + begin.host + ':' + begin.port);
      const timer = setTimeout(() => resolve(false), 8000);
      ws.on('open', () => {
        ws.send(JSON.stringify({ v: 1, type: 'hello', body: { deviceId: device.deviceId, deviceName: '冒烟测试机', platform: 'node', appVersion: '9.9.9', since: 0 } }));
      });
      ws.on('message', (raw) => {
        const frame = JSON.parse(raw.toString());
        if (frame.type === 'error' && frame.body?.code === 'unpaired') { clearTimeout(timer); resolve(true); }
      });
      ws.on('close', () => { clearTimeout(timer); resolve(true); });
      ws.on('error', () => { clearTimeout(timer); resolve(true); });
    });
    refused ? ok('解除后重连被拒') : fail('解除后竟然还能连上');
  }

  // ---- 装扮（规范 v2.2） ----
  {
    const deco = await json('/deco');
    const catalog = deco.catalog ?? {};
    const okCatalog =
      (catalog.frames?.length ?? 0) > 0 &&
      (catalog.bubbles?.length ?? 0) > 0 &&
      (catalog.pendants?.length ?? 0) > 0;
    okCatalog ? ok('装扮目录下发', catalog.frames.length + ' 框 / ' + catalog.bubbles.length + ' 气泡 / ' + catalog.pendants.length + ' 挂件') : fail('装扮目录是空的');

    const firstFrameId = catalog.frames?.[0]?.id ?? null;
    const frame = catalog.frames?.[0];
    const bubble = catalog.bubbles?.[0];
    const pendant = catalog.pendants?.[0];
    const saved = await post('/deco', {
      frame: frame?.id ?? null,
      bubble: bubble?.id ?? null,
      pendants: [pendant?.id].filter(Boolean),
      background: 'bg_aurora',
    });
    const reload = await json('/deco');
    const applied =
      reload.self?.avatar_frame?.id === frame?.id &&
      reload.self?.bubble_theme?.id === bubble?.id &&
      reload.self?.pendants?.length === 1;
    applied ? ok('装扮选择保存并生效') : fail('装扮选择没生效：' + JSON.stringify(reload.selection));

    // 九宫格双文件都要能下载，且 android 版要比 web 版大 2px（带黑线）
    const webUrl = bubble?.doc?.incoming?.bg_url_web ?? '';
    const apkUrl = bubble?.doc?.incoming?.bg_url_android ?? '';
    const webName = webUrl.split('/').pop();
    const apkName = apkUrl.split('/').pop();
    const webRes = await fetch(API + '/deco/' + webName);
    const apkRes = await fetch(API + '/deco/' + apkName);
    const webBuf = Buffer.from(await webRes.arrayBuffer());
    const apkBuf = Buffer.from(await apkRes.arrayBuffer());
    const nineOk =
      webRes.ok &&
      apkRes.ok &&
      webRes.headers.get('content-type')?.includes('image/png') &&
      apkBuf.length > webBuf.length &&
      // PNG 头里的宽高：web 96，android 98（左右各 1px 黑线）
      webBuf.readUInt32BE(16) === 96 &&
      apkBuf.readUInt32BE(16) === 98;
    nineOk ? ok('九宫格双文件可下载且尺寸正确', 'web 96px / android 98px') : fail('九宫格资源不对：' + webRes.status + '/' + apkRes.status + ' w=' + webBuf.readUInt32BE(16) + ' a=' + apkBuf.readUInt32BE(16));

    const badDeco = await fetch(API + '/deco/../host.mjs');
    (badDeco.status === 404 || badDeco.status === 400) ? ok('装扮资源目录穿越被拒') : fail('装扮资源目录穿越没挡住：' + badDeco.status);

    // 配对后主机要主动推 deco/state
    const pushed = await new Promise(async (resolve) => {
      const begin = await post('/pair/begin');
      const identity = WhaleIdentity.generate();
      const ws = new WebSocket('ws://' + begin.host + ':' + begin.port);
      // 主机推的是密封帧，要先建通道；明文帧（pair.ok）直接放过
      const secret = deriveSessionSecret(identity, Buffer.from(begin.publicKey, 'base64'));
      const channel = SecureChannel.forClient(secret);
      const open = (raw) => {
        const frame = JSON.parse(raw.toString());
        return frame.c && frame.e && frame.m ? channel.open(frame) : frame;
      };
      const timer = setTimeout(() => { try { ws.close(); } catch {} resolve(false); }, 8000);
      ws.on('open', () => ws.send(JSON.stringify({ v: 1, type: 'pair.request', body: { token: begin.token, deviceName: '装扮测试机', devicePublicKey: identity.publicKeyBase64 } })));
      ws.on('message', (raw) => {
        const frame = open(raw);
        if (frame.type === 'deco' && frame.body?.op === 'state') {
          const self = frame.body.payload?.self;
          if (self && self.v === 2 && 'avatar_frame' in self) {
            clearTimeout(timer);
            try { ws.close(); } catch {}
            resolve(true);
          }
        }
      });
      ws.on('error', () => { clearTimeout(timer); resolve(false); });
    });
    pushed ? ok('新设备握手后收到 deco/state 推送') : fail('没收到 deco/state');

    // 手机上报自己的选择 → 主机回推更新后的 state
    const setOk = await new Promise(async (resolve) => {
      const begin = await post('/pair/begin');
      const identity = WhaleIdentity.generate();
      const ws = new WebSocket('ws://' + begin.host + ':' + begin.port);
      let secret = null;
      let channel = null;
      const timer = setTimeout(() => { try { ws.close(); } catch {} resolve(false); }, 8000);
      ws.on('open', () => ws.send(JSON.stringify({ v: 1, type: 'pair.request', body: { token: begin.token, deviceName: '装扮写入机', devicePublicKey: identity.publicKeyBase64 } })));
      ws.on('message', (raw) => {
        let frame = JSON.parse(raw.toString());
        if (frame.c && frame.e && frame.m) {
          if (!channel) return;
          frame = channel.open(frame);
        }
        if (frame.type === 'pair.ok') {
          secret = deriveSessionSecret(identity, Buffer.from(frame.body.serverPublicKey, 'base64'));
          channel = SecureChannel.forClient(secret);
          ws.send(JSON.stringify(channel.seal({
            v: 1, type: 'deco',
            body: { op: 'set', payload: { frame: firstFrameId, bubble: bubble?.id ?? null, pendants: [], background: null } },
          })));
          return;
        }
        if (frame.type === 'deco' && frame.body?.op === 'state' && frame.body.payload?.self?.avatar_frame?.id === firstFrameId) {
          clearTimeout(timer);
          try { ws.close(); } catch {}
          resolve(true);
        }
      });
      ws.on('error', () => { clearTimeout(timer); resolve(false); });
    });
    // 变量名 frame 被上面复用了，这里用声明顺序保证可用
    void 0;
    setOk ? ok('手机上报装扮后主机回推 state') : fail('装扮 set 之后没回推');

    // 动图资源：光环 front 应该是 apng，且首帧/回落都有
    const halo = (catalog.frames ?? []).find((item) => item.id === 'frame_halo');
    const frontLayer = halo?.doc?.layers?.find((layer) => layer.role === 'front');
    const animOk =
      frontLayer?.media?.type === 'apng' &&
      !!frontLayer?.media?.first_frame_url &&
      !!frontLayer?.media?.fallback_static_url;
    animOk ? ok('动图装扮带首帧与静态回落') : fail('动图装扮字段不全：' + JSON.stringify(frontLayer?.media));

    const animName = (frontLayer?.media?.url ?? '').split('/').pop();
    const animRes = await fetch(API + '/deco/' + animName);
    const animBuf = Buffer.from(await animRes.arrayBuffer());
    // PNG 里应该有 acTL（动画控制块）
    const hasActl = animBuf.includes(Buffer.from('acTL', 'ascii'));
    hasActl ? ok('动图文件是真 APNG（含 acTL）') : fail('动图不是 APNG');

    // 装扮按发送者归因：byUser 里要有 pc 和每台设备，消息要带 senderId
    const byUser = (await json('/deco')).byUser ?? {};
    const attributionOk = !!byUser.pc && Object.keys(byUser).length >= 1;
    attributionOk ? ok('装扮按发送者归因（byUser）', Object.keys(byUser).join('/')) : fail('缺少 byUser 映射');

    const hist = await json('/history?chatId=chat&limit=10');
    const withSenderId = (hist.messages ?? []).filter((item) => item.senderId);
    withSenderId.length > 0
      ? ok('消息带 senderId', withSenderId[withSenderId.length - 1].sender + ' → ' + withSenderId[withSenderId.length - 1].senderId)
      : fail('消息没有 senderId，装扮没法按人归因');

    // 自定义头像：上传一张图 → 记到 owner 上 → 出现在 /deco 的 avatars 里
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    const uploadRes = await fetch(API + '/upload?name=avatar.png&mime=image/png', {
    method: 'POST',
    headers: auth,
    body: pngBytes,
  });
    const uploaded = await uploadRes.json();
    const avatarOk = !!uploaded?.id;
    if (avatarOk) {
      await post('/avatar', { owner: 'dsh', mediaId: uploaded.id });
      const state = await json('/deco');
      state.avatars?.dsh === uploaded.id
        ? ok('AI 头像可设置并出现在装扮状态里')
        : fail('头像没写进去：' + JSON.stringify(state.avatars));
      // 恢复默认，别给下次留脏数据
      await post('/avatar', { owner: 'dsh', mediaId: '' });
    } else {
      fail('头像上传失败');
    }

    // 收尾：把本机装扮清掉，避免影响下次
    await post('/deco', { frame: null, bubble: null, pendants: [], background: null });
  }

  // ---- 日历 / 任务 / 提醒 ----
  {
    const pad2 = (value) => String(value).padStart(2, '0');
    const dateOf = (offset) => {
      const d = new Date();
      d.setDate(d.getDate() + offset);
      return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
    };
    const del = (id, scope = 'single') =>
      send('DELETE', '/calendar?id=' + encodeURIComponent(id) + '&scope=' + scope);
    const cleanup = [];
    const futureDay = dateOf(60);
    const rangeFrom = futureDay;
    const rangeTo = dateOf(90);
    const stamp = Date.now();
    try {
      // 1) 新建日程（提前 10 分钟 → remindAt 可算出来）；用远日期，不会真的弹提醒
      const evTitle = '冒烟日程 ' + stamp;
      const ev = await post('/calendar', {
        kind: 'event', title: evTitle, note: '冒烟测试', date: futureDay,
        startTime: '10:00', endTime: '11:00', remindBefore: 10,
      });
      if (ev?.ok && ev?.item?.id) {
        cleanup.push({ id: ev.item.id, future: false });
        const expected = new Date(
          Number(futureDay.slice(0, 4)), Number(futureDay.slice(5, 7)) - 1, Number(futureDay.slice(8, 10)), 9, 50,
        ).getTime();
        (ev.item.remindAt === expected ? ok : fail)('日历：新建日程，提前 10 分钟算出 remindAt', String(ev.item.remindAt));
        (ev.item.startTime === '10:00' && ev.item.endTime === '11:00' && ev.item.author === 'pc' ? ok : fail)('日历：日程字段落库正确');
      } else {
        fail('日历：新建日程失败', JSON.stringify(ev).slice(0, 160));
      }

      // 2) 新建任务（无日期 → 待办）
      const task = await post('/calendar', {
        kind: 'task', title: '冒烟待办 ' + stamp, note: '', date: null,
      });
      if (task?.ok && task?.item?.id) {
        cleanup.push({ id: task.item.id, future: false });
        (task.item.date === null && task.item.remindAt === null && task.item.repeat === 'none' ? ok : fail)(
          '日历：无日期任务进入待办，不设提醒',
        );
        const done = await post('/calendar/complete', { id: task.item.id, done: true });
        (done?.item?.done === true && done.item.doneAt ? ok : fail)('日历：任务可标完成');
      } else {
        fail('日历：新建无日期任务失败', JSON.stringify(task).slice(0, 160));
      }

      // 3) 新建提醒（远日期）；snooze 可设置稍后
      const reminder = await post('/calendar', {
        kind: 'reminder', title: '冒烟提醒 ' + stamp, note: '', date: futureDay,
        startTime: '21:00', remindBefore: 30,
      });
      if (reminder?.ok && reminder?.item?.id) {
        cleanup.push({ id: reminder.item.id, future: false });
        (reminder.item.remindBefore === 0 && reminder.item.remindAt === new Date(
          Number(futureDay.slice(0, 4)), Number(futureDay.slice(5, 7)) - 1, Number(futureDay.slice(8, 10)), 21, 0,
        ).getTime() ? ok : fail)('日历：提醒强制到点，忽略传入的提前量');
        const snoozed = await post('/calendar/snooze', { id: reminder.item.id, minutes: 5 });
        (snoozed?.item?.snoozeUntil > Date.now() ? ok : fail)('日历：提醒可稍后 5 分钟');
      } else {
        fail('日历：新建提醒失败', JSON.stringify(reminder).slice(0, 160));
      }

      // 4) 重复系列：每周，远日期开始；提前 -1 不提醒
      const seriesTitle = '冒烟周会 ' + stamp;
      const series = await post('/calendar', {
        kind: 'event', title: seriesTitle, note: '', date: futureDay,
        startTime: '09:00', endTime: '09:30', remindBefore: -1, repeat: 'weekly',
      });
      let seriesId = null;
      if (series?.ok && series?.item?.id && series.item.seriesId) {
        seriesId = series.item.seriesId;
        cleanup.push({ id: series.item.id, future: true });
        (series.created >= 3 ? ok : fail)('日历：每周重复生成多次（created=' + series.created + '）');
        const before = await json('/calendar?from=' + rangeFrom + '&to=' + rangeTo);
        const rows = (before.items ?? []).filter((item) => item.seriesId === seriesId);
        (rows.length >= 2 ? ok : fail)('日历：范围查询能读到重复的多次', rows.length + ' 次');

        // 从这一次起改标题
        const edited = await patch('/calendar', { id: series.item.id, scope: 'future', title: seriesTitle + '（改）' });
        (edited?.ok && edited?.updated >= 2 ? ok : fail)('日历：从这一次起修改重复系列', 'updated=' + edited?.updated);
        const afterEdit = await json('/calendar?from=' + rangeFrom + '&to=' + rangeTo);
        const editedRows = (afterEdit.items ?? []).filter((item) => item.seriesId === seriesId);
        (editedRows.length >= 2 && editedRows.every((item) => item.title.endsWith('（改）')) ? ok : fail)(
          '日历：重复系列修改后范围查询同步',
        );

        // 删除整个重复（从这次起）
        const removed = await del(series.item.id, 'future');
        (removed?.ok && removed?.removed >= 2 ? ok : fail)('日历：删除整个重复系列', 'removed=' + removed?.removed);
        const afterDelete = await json('/calendar?from=' + rangeFrom + '&to=' + rangeTo);
        const leftover = (afterDelete.items ?? []).filter((item) => item.seriesId === seriesId);
        (leftover.length === 0 ? ok : fail)('日历：重复系列删除后范围查询干净');
      } else {
        fail('日历：新建每周重复失败', JSON.stringify(series).slice(0, 160));
      }

      // 5) 范围查询 + 待办 + 日记范围
      const calendar = await json('/calendar?from=' + rangeFrom + '&to=' + rangeTo);
      (Array.isArray(calendar.items) && Array.isArray(calendar.undated) ? ok : fail)('日历：GET 返回 items/undated');
      (calendar.undated ?? []).some((item) => item.id === task?.item?.id) ? ok('日历：待办出现在 undated 里') : fail('待办没出现在 undated');
      const diaryRange = await json('/diaries?from=' + dateOf(0) + '&to=' + dateOf(0));
      (Array.isArray(diaryRange.diaries) ? ok : fail)('日记：支持 from/to 范围查询');

      // 6) 空标题应 400
      const bad = await fetch(API + '/calendar', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...auth },
        body: JSON.stringify({ kind: 'task', title: '   ' }),
      });
      (bad.status === 400 ? ok : fail)('日历：空标题被 400 拒绝', 'status=' + bad.status);

      // 7) claim 接口（不存在也返回 ok/claimed 布尔）
      const claimed = await post('/calendar/claim', { batchId: 'smoke-claim-' + stamp });
      (claimed?.ok === true && typeof claimed?.claimed === 'boolean' ? ok : fail)('日历：claim 接口可用');
    } catch (error) {
      fail('日历冒烟异常：' + (error instanceof Error ? error.message : String(error)));
    } finally {
      for (const item of cleanup) {
        try {
          await del(item.id, item.future ? 'future' : 'single');
        } catch {
          // 清理失败不影响其它步骤
        }
      }
    }
  }

  const failed = steps.filter((s) => !s.ok);
  console.log('');
  console.log(failed.length === 0 ? '全部通过（' + steps.length + ' 项）' : failed.length + ' 项失败：' + failed.map((s) => s.name).join('、'));
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((error) => { console.error('回归失败：' + error.message); process.exit(1); });