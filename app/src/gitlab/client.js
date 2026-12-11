// gitlab/client.js —— M2b GitLab 集成适配器（零依赖，Node >= 18 全局 fetch）
// 职责（只读 + 评论回写，不接管合并 —— 设计方案 D2 决策）：
//   listProjects / listMRs / getMR / getMRDiff：拉取 MR 及其 diff 文本
//   postMRNote：把采纳的评审发现回写为 MR 评论（notes API）
//   verifyWebhook：webhook 令牌校验 + merge_request 事件解析（幂等键 = projectId+iid+lastCommit）
// 未配置 GitLab（config 无 gitlab 段）时全平台功能不受影响（个人模式不变）。
'use strict';

// v2.22.1：Webhook URL 上的按仓库参数（skipDirs / skipNonCode / autoCritic / flowchart / journey / project / token / gl）
const params = require('./webhookParams');
const { diagnosis } = require('./diagnostics');
// 多实例：secret 比较改恒定时间（长度不等先返回 false，否则 timingSafeEqual 会抛 → webhook 500）
const secrets = require('./secrets');

// v2.6.30（P1-4）：GitLab API 调用加 AbortController 超时，默认 60s（模块级可注入，测试可调小）。
let gitlabTimeoutMs = 60000;
function setGitlabTimeoutMs(ms) {
  const n = Number(ms);
  if (Number.isFinite(n) && n > 0) gitlabTimeoutMs = n;
}
function getGitlabTimeoutMs() { return gitlabTimeoutMs; }

function createGitlab(cfg) {
  const conf = cfg && cfg.gitlab;
  const baseUrl = (conf && conf.baseUrl || '').replace(/\/+$/, '');
  const token = (conf && conf.token) || '';
  const webhookSecret = (conf && conf.webhookSecret) || '';

  function configured() { return !!(baseUrl && token); }
  function assertConfigured() {
    // 多实例后「config.yaml 里没配」是错的说法：地址与令牌现在来自「GitLab 集成」面板里的某个实例
    if (!configured()) throw new Error('该 GitLab 实例的地址或访问令牌缺失（请到「GitLab 集成」面板补齐后再试）');
  }

  async function call(apiPath, opts = {}) {
    assertConfigured();
    // 超时中断：AbortController（P1-4），错误文案可操作
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), gitlabTimeoutMs);
    let res;
    try {
      const target = new URL(baseUrl);
      if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password || target.search || target.hash)
        throw Object.assign(new Error('实例根地址格式非法'), { code: 'ERR_INVALID_URL' });
      res = await fetch(baseUrl + apiPath, {
        redirect: 'manual', method: opts.method || 'GET',
        headers: {
          'PRIVATE-TOKEN': token,
          'Content-Type': 'application/json'
        },
        body: opts.body ? JSON.stringify(opts.body) : undefined,
        signal: ac.signal
      });
      if (!res.ok) throw Object.assign(new Error('GitLab HTTP ' + res.status), { upstreamStatus: res.status });
      if (res.status === 204) return null;
      const data = await res.json();
      if ((apiPath.startsWith('/api/v4/projects?') || apiPath.includes('/merge_requests?')) && !Array.isArray(data))
        throw Object.assign(new Error('列表响应格式错误'), { code: 'INVALID_API_RESPONSE' });
      return data;
    } catch (e) {
      const [, projectId, iid] = /\/projects\/([^/?]+)(?:\/merge_requests\/(\d+))?/.exec(apiPath) || [];
      const details = diagnosis(e, { stage: apiPath.split('?')[0], projectId, iid, write: !!opts.method });
      throw Object.assign(new Error(details.message), { details, upstreamStatus: details.upstreamStatus });
    } finally { clearTimeout(timer); }
  }

  // ---- 只读 ----
  async function listProjects(search, page = 1, perPage = 20) {
    const s = search ? `&search=${encodeURIComponent(search)}` : '';
    return call(`/api/v4/projects?membership=true&simple=true&per_page=${perPage}&page=${page}${s}`);
  }
  async function listMRs(projectId, state = 'opened') {
    return call(`/api/v4/projects/${encodeURIComponent(projectId)}/merge_requests?state=${state}&per_page=50`);
  }
  async function getMR(projectId, mrIid) {
    return call(`/api/v4/projects/${encodeURIComponent(projectId)}/merge_requests/${encodeURIComponent(mrIid)}`);
  }
  // MR 的全部变更 diff 文本（changes API）
  // 每段 change 合成标准 `diff --git` 头 + 状态标记（new file / deleted file / rename），
  // 保证 parseUnifiedDiff 能可靠切分文件并捕获 A/M/D/R 状态（GitLab 的 diff 字段常缺这些头）。
  async function getMRDiff(projectId, mrIid) {
    const mr = await call(`/api/v4/projects/${encodeURIComponent(projectId)}/merge_requests/${encodeURIComponent(mrIid)}/changes`);
    const changes = mr.changes || [];
    return {
      mr: {
        projectId: String(mr.project_id), iid: mr.iid, title: mr.title,
        author: mr.author && mr.author.username, state: mr.state,
        sourceBranch: mr.source_branch, targetBranch: mr.target_branch,
        // v2.16.0：分叉（fork）MR 的 source 分支在 source_project_id 仓库里，拉源码要用它定位克隆地址
        sourceProjectId: String(mr.source_project_id || mr.project_id),
        targetProjectId: String(mr.target_project_id || mr.project_id),
        webUrl: mr.web_url, lastCommit: mr.sha || (mr.diff_refs && mr.diff_refs.head_sha) || '',
        diffBaseSha: mr.diff_refs?.base_sha || '',
        description: mr.description || '',
        // v2.20.5：MR 模式下工具条要显示「项目路径 · 分支 → 分支」而不是 `gitlab-mr:1!1`。
        // /changes 接口不一定带 path_with_namespace，从 web_url 里取（.../<namespace>/<project>/-/merge_requests/N）。
        // references.full 形如 `root/argusrepo!1` —— 取 `!` 之前那段才是项目路径。
        // （第一版写成 replace(/^[^!]*!/,'') 把前半段删掉了，只剩 `1`，实测踩到。）
        projectPath: (() => {
          const full = mr.references && mr.references.full ? String(mr.references.full) : '';
          const at = full.lastIndexOf('!');
          if (at > 0) return full.slice(0, at);
          const m = /^https?:\/\/[^/]+\/(.+?)\/-\/merge_requests\/\d+/.exec(String(mr.web_url || ''));
          return m ? m[1] : '';
        })()
      },
      diffText: changes.map(c => {
        const newPath = c.new_path || c.path || '';
        const oldPath = c.old_path || newPath;
        const head = ['diff --git a/' + oldPath + ' b/' + newPath];
        if (c.new_file) head.push('new file mode ' + (c.b_mode || '100644'));
        if (c.deleted_file) head.push('deleted file mode ' + (c.a_mode || '100644'));
        if (c.renamed_file) head.push('rename from ' + oldPath, 'rename to ' + newPath);
        return head.join('\n') + '\n' + (c.diff || '');
      }).join('\n')
    };
  }

  // v2.16.0：取 GitLab 项目对象（MR 拉源码到本地时用 http_url_to_repo / ssh_url_to_repo）。
  // 返回归一化字段，供 trigger 层直接拼克隆地址与落点目录名。
  async function getProject(projectId) {
    const p = await call(`/api/v4/projects/${encodeURIComponent(projectId)}`);
    return {
      id: String(p.id || projectId),
      httpUrlToRepo: p.http_url_to_repo || '',
      sshUrlToRepo: p.ssh_url_to_repo || '',
      defaultBranch: p.default_branch || 'main',
      pathWithNamespace: p.path_with_namespace || ''
    };
  }

  // ---- 回写（D2：只写评论，不碰合并状态） ----
  async function postMRNote(projectId, mrIid, body) {
    return call(`/api/v4/projects/${encodeURIComponent(projectId)}/merge_requests/${encodeURIComponent(mrIid)}/notes`, {
      method: 'POST',
      body: { body: String(body || '').slice(0, 1000000) }
    });
  }
  // v2.21.0：写 MR 描述（结论写进描述顶部的固定区块，不会被提交记录刷走）
  async function updateMRDescription(projectId, mrIid, description) {
    return call(`/api/v4/projects/${encodeURIComponent(projectId)}/merge_requests/${encodeURIComponent(mrIid)}`, {
      method: 'PUT',
      body: { description: String(description == null ? '' : description).slice(0, 1000000) }
    });
  }
  // GitLab notes 删除接口；评审同步使用 editMRNote。
  async function deleteMRNote(projectId, mrIid, noteId) {
    return call(`/api/v4/projects/${encodeURIComponent(projectId)}/merge_requests/${encodeURIComponent(mrIid)}/notes/${encodeURIComponent(noteId)}`, {
      method: 'DELETE'
    });
  }
  // MR 回链：把「已开始评审」那条评论改写成结论（不新增评论，见 gitlab/backlink.js §③）
  async function editMRNote(projectId, mrIid, noteId, body) {
    return call(`/api/v4/projects/${encodeURIComponent(projectId)}/merge_requests/${encodeURIComponent(mrIid)}/notes/${encodeURIComponent(noteId)}`, {
      method: 'PUT',
      body: { body: String(body || '').slice(0, 1000000) }
    });
  }

  // ---- webhook ----
  // 校验令牌 + 解析 merge_request 事件 → {projectId, iid, action, lastCommit, title}
  //
  // GitLab Secret Token 请求头优先。没有头才允许用旧 URL 的 token。
  function verifyWebhook(req, body) {
    if (!webhookSecret) return { ok: false, error: '该实例的平台 secret 为空' };
    const url = parseUrlOf(req);
    const p = params.parseWebhookParams(url.search ? url.search.slice(1) : '');
    const headerToken = String((req.headers && req.headers['x-gitlab-token']) || '');
    const got = headerToken || p.token;
    // 恒定时间比较（P0-4）。sameSecret 内部先判长度，长度不等直接 false，不会抛。
    if (!secrets.sameSecret(got, webhookSecret)) return { ok: false, missingToken: !got, error: 'webhook 令牌不匹配' };
    if (body.object_kind !== 'merge_request') return { ok: false, error: null }; // 非 MR 事件：安静忽略
    const attrs = body.object_attributes || {};
    const ev = {
      projectId: String(body.project && body.project.id || attrs.project_id || ''),
      iid: String(attrs.iid || ''),
      action: attrs.action || 'open',
      lastCommit: attrs.last_commit && attrs.last_commit.id || attrs.sha || '',
      title: attrs.title || '',
      sourceBranch: attrs.source_branch, targetBranch: attrs.target_branch
    };
    // 项目限定：带了 project 就必须对上（对不上直接拒，不跑任务 —— 避免「这条 URL 能改别的仓库」）
    if (p.project && String(p.project) !== ev.projectId) {
      return { ok: false, error: `webhook 限定了项目 ${p.project}，但事件来自项目 ${ev.projectId}`, projectMismatch: true };
    }
    return { ok: true, event: ev, params: p };
  }

  // 从 req 里尽量还原 URL（只看查询串，不需要 host）
  function parseUrlOf(req) {
    const raw = String((req && req.url) || '');
    const i = raw.indexOf('?');
    const search = i >= 0 ? raw.slice(i) : '';
    return { search, pathname: i >= 0 ? raw.slice(0, i) : raw };
  }

  // 幂等键：同一 MR 的同一头提交只触发一次自动评审
  function idempotencyKey(ev) { return `mr-${ev.projectId}-${ev.iid}-${ev.lastCommit || 'na'}`; }

  // ---- 测试连接（A4）----
  // 用 `GET /api/v4/user` 判定「地址通不通 + 令牌有没有效」：它只要 api/read_user 权限，任何角色都能调。
  // 版本号走 `/api/v4/version`：**需要 admin**，403 时不显示版本、也不判失败（A-3）。
  async function testConnection() {
    if (!configured()) return { ok: false, state: 'unreachable', message: '请先填写实例地址和访问令牌。' };
    try {
      const me = await call('/api/v4/user');
      if (!me?.username) throw Object.assign(new Error('身份端点响应不完整'), { code: 'INVALID_API_RESPONSE' });
      let version = '', versionWarning = '';
      try {
        const v = await call('/api/v4/version');
        version = String((v && v.version) || '');
        if (!version) versionWarning = '版本未知：版本端点未返回版本号，请检查代理路径。';
      } catch (e) {
        /* silent-ok: 版本端点失败只影响版本号展示，连通性仍以 /user 成功为准 */
        versionWarning = '版本未知：' + e.message;
      }
      return {
        ok: true,
        state: 'ok', message: versionWarning && ('已认到 ' + me.username + '；' + versionWarning),
        identity: {
          username: String((me && me.username) || ''),
          name: String((me && me.name) || ''),
          version
        }
      };
    } catch (e) {
      const details = e.details || diagnosis(e, { stage: 'API 身份' });
      return { ok: false, state: details.reason === 'token_invalid' ? 'token_invalid' : 'unreachable', ...details };
    }
  }

  return { configured, baseUrl, listProjects, listMRs, getMR, getMRDiff, getProject, postMRNote, editMRNote, deleteMRNote, updateMRDescription, verifyWebhook, idempotencyKey, testConnection };
}

module.exports = { createGitlab, setGitlabTimeoutMs, getGitlabTimeoutMs };
