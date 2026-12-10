// gitlab/gateway.js —— 「实例 id → GitLab client」的解析与缓存（多实例的唯一入口）
//
// 为什么要有这一层（设计 D-1）：
//   接多实例之前，`client.js` 是个**单例闭包**（createGitlab 里锁着 baseUrl/token/secret），
//   10 多处调用点直接 `gitlab.xxx()`。若把 instanceId 硬加进这 10 多个函数的签名，
//   每个函数都要改，MCP / trigger / webhook 三处还得各记一遍。
//   这里换成适配器 + 装配：`gateway.forInstance(id)` 返回**形状完全相同**的 client，
//   调用点只多一行「取 client」，其余一字不改。
//
// 两件事必须同时成立，否则中间提交要么起不来、要么静默走错实例：
//   ① **保存即生效**：缓存键是 `id:rev`，任何写操作 rev+1 → 下一次调用自然拿到新 client
//      （P0-2 / P0-13：用户改了令牌，不该重启服务才生效）。
//   ② **绝不静默猜实例**：gateway 同时实现旧 `gitlab` 对象的 13 个方法当替身 ——
//      走「默认解析规则」（0 个启用实例 → NO_INSTANCE；恰好 1 个 → 用它；≥2 个 → INSTANCE_REQUIRED），
//      拿不到就抛错，绝不落到某个实例上。
'use strict';
const { createGitlab } = require('./client');
const identity = require('./identity');
const secrets = require('./secrets');
const params = require('./webhookParams');

// Webhook 路由失败的文案（§5.2 W1–W8；中英标点统一用中文标点）
const MSG = {
  notFound: (gl) => `找不到 Webhook 地址里的 GitLab 实例（gl=${gl || '（空）'}）。它可能已被删除，或地址被手工改坏了 —— 请到「GitLab 集成」面板重新复制该实例的 Webhook 地址。`,
  noInstance: () => '还没有接入任何 GitLab 实例：请登录后在「GitLab 集成」面板新增一个。',
  instanceRequired: (names) => `当前有多套 GitLab 接入（${names || '多套'}），这条老地址不带实例标识，无法判断事件属于哪一套。请到「GitLab 集成」面板复制对应实例的地址（形如 …?gl=gli_xxxxxxxx）。`,
  requiredForApi: () => '当前有多套 GitLab 接入，请先选择要操作哪一个实例。',
  secretEmpty: () => '该实例的平台 secret 为空：请到面板点「重新生成」后显示 secret 并更新该实例所有项目的 Secret Token。',
  badSecret: (name) => `webhook 令牌不匹配（该地址属于实例「${name || '未命名'}」）。请显示本实例 secret，更新 GitLab 项目的 Secret Token。`
};

/**
 * 创建网关。
 * @param {object} deps
 *   instances   —— 实例存储（必须有 get / getSync / list / counts / legacyFallbackAllowed）
 *   config      —— 全站配置（只读 publicBaseUrl，作为回链基址的回落）
 *   createClient —— 单实例 client 工厂（默认 createGitlab；单测可注入假件）
 */
function createGateway(deps) {
  const d = deps || {};
  const instances = d.instances;
  if (!instances) throw new Error('createGateway 需要 instances（GitLab 实例存储）');
  const config = d.config || {};
  const makeClient = typeof d.createClient === 'function' ? d.createClient : createGitlab;

  // id -> { rev, client }：rev 变了就重建（保存即生效）
  const cache = new Map();

  function clientOf(rec) {
    const key = rec.id;
    const hit = cache.get(key);
    if (hit && hit.rev === rec.rev) return hit.client;
    const client = makeClient({
      gitlab: { baseUrl: rec.baseUrl, token: rec.token, webhookSecret: rec.webhookSecret }
    });
    cache.set(key, { rev: rec.rev, client });
    return client;
  }

  /**
   * 取某个实例的 client。**同步**（产物/队列/触发链路里到处是「顺手取一下」的场景）。
   * @param {string} id 实例 id
   * @returns {object|null} 实例不存在 → null（调用方给 404/400，不抛）
   */
  function forInstance(id) {
    const rec = typeof instances.getSync === 'function' ? instances.getSync(id) : null;
    if (!rec) return null;
    return clientOf(rec);
  }

  /** 取实例实体（同步；含 token/secret，只能内部用）。 */
  function instanceOf(id) {
    return typeof instances.getSync === 'function' ? instances.getSync(id) : null;
  }

  /** 缓存失效（删除实例 / 站点目录切换时调）。 */
  function invalidate(id) {
    if (id) cache.delete(String(id));
    else cache.clear();
  }

  /** 实例计数（0/1/多 的判定依据）。 */
  function stats() {
    if (typeof instances.counts === 'function') return instances.counts();
    return { total: 0, enabled: 0 };
  }

  function enabledInstances() {
    // 同步路径：seed 已完成（server.js 启动时 warmup）后 getSync/listSync 读的是磁盘现值
    const all = typeof instances.listSync === 'function' ? instances.listSync() : [];
    return Array.isArray(all) ? all.filter(rec => rec.enabled) : [];
  }
  async function enabledList() {
    const all = await instances.list();
    return (Array.isArray(all) ? all : []).filter(rec => rec.enabled);
  }

  /**
   * 非 webhook 场景（REST / MCP / trigger）的实例解析。规则与 webhook 同口径，**不猜实例**：
   *   传了 id   → 必须存在（找不到 404 INSTANCE_NOT_FOUND）
   *   没传 id   → 0 个启用实例 502 NO_INSTANCE；恰好 1 个 → 用它；≥2 个 → 400 INSTANCE_REQUIRED
   * @param {string} idOrEmpty
   * @returns {Promise<{ok:true, client:object, instance:object}|{ok:false, status:number, body:object}>}
   */
  async function resolveForRequest(idOrEmpty) {
    const id = String(idOrEmpty == null ? '' : idOrEmpty).trim();
    if (id) {
      const rec = await instances.get(id);
      if (!rec) {
        return { ok: false, status: 404, code: 'INSTANCE_NOT_FOUND', body: { ok: false, code: 'INSTANCE_NOT_FOUND', error: '找不到这个 GitLab 实例：它可能已被删除，请刷新面板。' } };
      }
      if (!rec.enabled) return { ok: false, status: 409, code: 'INSTANCE_DISABLED', body: { ok: false, code: 'INSTANCE_DISABLED', error: '该 GitLab 实例已停用，请重新选择' } };
      return { ok: true, client: clientOf(rec), instance: rec };
    }
    const list = await enabledList();
    if (list.length === 1) {
      return { ok: true, client: clientOf(list[0]), instance: list[0] };
    }
    if (list.length === 0) {
      return { ok: false, status: 502, code: 'NO_INSTANCE', body: { ok: false, code: 'NO_INSTANCE', error: '还没有接入任何 GitLab 实例：请先在「GitLab 集成」面板新增一个。' } };
    }
    return {
      ok: false, status: 400, code: 'INSTANCE_REQUIRED',
      body: {
        ok: false, code: 'INSTANCE_REQUIRED', error: MSG.requiredForApi(),
        instances: list.map(rec => ({ id: rec.id, name: rec.name, baseUrl: rec.baseUrl }))
      }
    };
  }

  /**
   * Webhook 入口的实例解析 + 验签（设计 §5.2 W1–W10，逐格都有确定行为）。
   *
   * 状态码口径：认证类失败（找不到实例 / secret 不对 / 没实例）用 4xx —— 让 GitLab 侧显示「失败」，
   * 用户能立刻发现地址贴错了；若回 200，GitLab 页面全绿，用户永远不知道。
   * 业务忽略（关自动评审 / 非 MR 事件）用 200 + ignored。
   *
   * @param {object} req HTTP 请求
   * @param {object} body 已解析的 JSON 体
   * @returns {Promise<{ok:true, client:object, instance:object, event:object, params:object}
   *                 |{ok:false, status:number, code:string, body:object}>}
   */
  async function resolveForWebhook(req, body) {
    // 播种要先跑完（老部署升级后第一次请求就必须能命中那条「默认」实例）
    await instances.warmup();
    const raw = String((req && req.url) || '');
    const qi = raw.indexOf('?');
    const qs = qi >= 0 ? raw.slice(qi + 1) : '';
    const p = params.parseWebhookParams(qs);
    const gl = String(p.gl || '').trim();
    // 「地址里写了 gl= 但值是空的」与「压根没写 gl」是两回事：
    // 前者是地址被手工改坏（W2），后者才走老地址兼容（W4/W5）。
    const glPresent = /(?:^|&)gl=/.test(qs);
    const all = await instances.list();

    let rec = null;
    if (gl || glPresent) {
      // W1 / W2：格式不合法与库里没有 → 同一份 404（用户视角都是「找不到实例」）
      if (!identity.INSTANCE_ID_RE.test(gl)) {
        return {
          ok: false, status: 404, code: 'INSTANCE_NOT_FOUND',
          body: {
            ok: false, code: 'INSTANCE_NOT_FOUND', error: MSG.notFound(gl),
            instances: all.map(r => ({ id: r.id, name: r.name }))
          }
        };
      }
      rec = all.find(r => r.id === gl) || null;
      if (!rec) {
        return {
          ok: false, status: 404, code: 'INSTANCE_NOT_FOUND',
          body: {
            ok: false, code: 'INSTANCE_NOT_FOUND', error: MSG.notFound(gl),
            instances: all.map(r => ({ id: r.id, name: r.name }))
          }
        };
      }
    } else {
      const enabled = all.filter(r => r.enabled);
      // W3：一个都没接入（升级前的空部署）
      if (!enabled.length) {
        return { ok: false, status: 401, code: 'NO_INSTANCE', body: { ok: false, code: 'NO_INSTANCE', error: MSG.noInstance() } };
      }
      // W5：多套接入 + 老地址（不带 gl）→ 400 且列出实例名（不猜、不静默丢弃、不回 200）
      if (enabled.length >= 2) {
        const names = enabled.map(r => r.name).join('、');
        return {
          ok: false, status: 400, code: 'INSTANCE_REQUIRED',
          body: {
            ok: false, code: 'INSTANCE_REQUIRED', error: MSG.instanceRequired(names),
            instances: enabled.map(r => ({ id: r.id, name: r.name, baseUrl: r.baseUrl }))
          }
        };
      }
      // W4：恰好一个 → 老地址零改动可用（升级路径）
      rec = enabled[0];
    }

    // W6：该实例关了自动评审 → 200 + ignored（PRD P1-4 要的「安静忽略」）
    if (!rec.enabled) {
      return {
        ok: false, status: 200, code: 'INSTANCE_AUTOREVIEW_OFF',
        body: { ok: true, ignored: true, code: 'INSTANCE_AUTOREVIEW_OFF', reason: '该实例已关闭自动评审（面板里可以打开）' }
      };
    }
    // W7：secret 为空 → 401（用户点「重新生成」就能救）
    if (!rec.webhookSecret) {
      return { ok: false, status: 401, code: 'INSTANCE_SECRET_EMPTY', body: { ok: false, code: 'INSTANCE_SECRET_EMPTY', error: MSG.secretEmpty() } };
    }

    const client = clientOf(rec);
    const v = client.verifyWebhook(req, body);
    if (!v.ok) {
      // error === null → 非 MR 事件：验签已通过，安静 200（W10：必须在验签之后才判，避免无鉴权信息泄漏）
      if (!v.error) return { ok: false, status: 200, code: 'NOT_MR_EVENT', body: { ok: true, ignored: true } };
      if (v.projectMismatch) {
        // W9：叠在实例校验之后的第二道（既有行为不变）
        return { ok: false, status: 401, code: 'PROJECT_MISMATCH', body: { ok: false, code: 'PROJECT_MISMATCH', error: v.error } };
      }
      // W8：文案带实例名，用户一眼看出「地址和 secret 配错实例了」
      return {
        ok: false, status: 401, code: 'WEBHOOK_BAD_SECRET',
        body: { ok: false, code: 'WEBHOOK_BAD_SECRET', error: (v.missingToken ? '缺少 GitLab Secret Token。' : '') + MSG.badSecret(rec.name) }
      };
    }

    // 实例身份只由 URL 上的 gl 决定，**绝不允许**用请求体里的 project.id 反推
    const event = Object.assign({}, v.event, { instanceId: rec.id });
    return { ok: true, client, instance: rec, event, params: v.params || p };
  }

  /**
   * 幂等键：`mr-<instanceId>-<pid>-<iid>-<sha>`（旧格式 `mr-<pid>-<iid>-<sha>` 仍会生成 —— 老记录匹配得上）。
   * @param {object} ev
   * @returns {string}
   */
  function idempotencyKey(ev) {
    const x = ev || {};
    const inst = String(x.instanceId || '');
    const head = identity.INSTANCE_ID_RE.test(inst) ? `mr-${inst}` : 'mr';
    return `${head}-${x.projectId}-${x.iid}-${x.lastCommit || 'na'}`;
  }

  /**
   * 回链基址：实例 publicBaseUrl → config.gitlab.publicBaseUrl → 请求 origin（§5.4）。
   * @param {object} instance
   * @param {string} [origin]
   * @returns {string}
   */
  function backlinkBase(instance, origin) {
    const rec = instance || {};
    const own = String(rec.publicBaseUrl || '').trim();
    if (own) return own;
    const cfgBase = String((config.gitlab && config.gitlab.publicBaseUrl) || '').trim();
    if (cfgBase) return cfgBase;
    return String(origin || '').trim();
  }

  function instanceCount() {
    return stats();
  }

  // ---------- 旧 `gitlab` 对象替身（设计 §5.5）----------
  // 语义：按默认解析规则取一个 client（0 → NO_INSTANCE / 1 → 用它 / 多 → INSTANCE_REQUIRED），
  // 拿不到就抛错。这样分期改调用点的过程中，服务随时能启动，且**老路径不会静默走错实例**。
  function defaultClient() {
    const list = enabledInstances();
    if (list.length === 1) return clientOf(list[0]);
    if (list.length === 0) throw new Error('还没有接入任何 GitLab 实例：请先在「GitLab 集成」面板新增一个。');
    throw new Error(MSG.requiredForApi());
  }
  const forward = (name) => function (...args) {
    const client = defaultClient();
    if (!client || typeof client[name] !== 'function') throw new Error('当前 GitLab 客户端不支持 ' + name);
    return client[name](...args);
  };

  const substitute = {
    configured: () => {
      try { return !!defaultClient().configured(); } catch (e) { return false; }
    },
    listProjects: forward('listProjects'),
    listMRs: forward('listMRs'),
    getMR: forward('getMR'),
    getMRDiff: forward('getMRDiff'),
    getProject: forward('getProject'),
    postMRNote: forward('postMRNote'),
    editMRNote: forward('editMRNote'),
    deleteMRNote: forward('deleteMRNote'),
    updateMRDescription: forward('updateMRDescription'),
    verifyWebhook: forward('verifyWebhook'),
    testConnection: forward('testConnection'),
    // 幂等键与 client 无关（只吃事件），这里给出实例无关版本（不带 instanceId → 旧串）
    idempotencyKey: (ev) => idempotencyKey(ev),
    // configured() 之外，旧代码还直接读 `gitlab.baseUrl`（属性，不是方法）
    get baseUrl() {
      try { return defaultClient().baseUrl; } catch (e) { return ''; }
    }
  };

  return Object.assign({
    forInstance, instanceOf, invalidate, reset: () => cache.clear(),
    // 站点工作目录热切换（server.js 的 switchTo 循环按 setRoot 通知各适配器）
    setRoot: () => cache.clear(),
    resolveForRequest, resolveForWebhook,
    idempotencyKey, backlinkBase, instanceCount, instanceCountSync: stats,
    webhookMessages: MSG
  }, substitute);
}

module.exports = { createGateway, GATEWAY_MESSAGES: MSG };
