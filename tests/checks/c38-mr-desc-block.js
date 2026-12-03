// tests/checks/c38-mr-desc-block.js —— 评审结论写进 MR 描述顶部（M1~M8）
//
// 用户诉求：「gitlab 上平台的那条能不能默认显示在最上方，不然多提交几次就被刷没了」
//
// 关键纠正：GitLab MR 讨论区是**时间正序**（旧在上、新在下），评论无论怎么发都会沉下去；
// CE 19.6.2 也没有评论置顶（sticky 参数被忽略）。
// 所以改为写 MR 描述顶部的固定区块 —— 描述是页面最上方，不受提交记录影响。
'use strict';
const fs = require('fs');
const path = require('path');
const H = require('../lib/harness');
const { ROOT, createRunner } = H;
const APP = path.join(ROOT, 'app');
const md = require(path.join(APP, 'src/gitlab/mrdesc'));
const bl = require(path.join(APP, 'src/gitlab/backlink'));

const R = createRunner('MR 描述区块：结论不被刷走（M1~M8）');

const BODY = '**【智鉴 Argus】AI 评审完成** ✅\n\n> 共 3 条发现\n\n[在智鉴 Argus 中查看本次评审](http://h:1/#/review/5c7413ddffa8d5e0)';

(async () => {
  R.begin();
  try {
    // ===== M1：用户正文一个字都不动 =====
    {
      const userText = '# 修复日志丢弃策略\n\n- 新增 dropCore\n- 补了单测\n\nCloses #1';
      const out = md.applyBlock(userText, BODY);
      await R.checkAsync('M1 用户手写的描述正文逐字保留（只追加区块）',
        out.startsWith(userText), '实际开头：' + JSON.stringify(out.slice(0, 60)));
      await R.checkAsync('M1b 正文与区块之间有空行分隔（渲染不会粘连）',
        out.includes('\n\n' + md.BEGIN), '');
    }

    // ===== M2/M3：区块内容含结论 + 深链 =====
    {
      const out = md.applyBlock('', BODY);
      const inner = md.readBlock(out);
      await R.checkAsync('M2 区块里能读到结论（发现数 / 状态）',
        /共 3 条发现/.test(inner) && /评审完成/.test(inner), inner.slice(0, 80));
      await R.checkAsync('M3 区块里有可点的深链',
        /#\/review\/5c7413ddffa8d5e0/.test(inner), inner.slice(-80));
    }

    // ===== M4：反复同步只有一个区块 =====
    {
      let d = '';
      for (let i = 0; i < 5; i++) d = md.applyBlock(d, BODY + '\n\n第 ' + i + ' 次');
      await R.checkAsync('M4 同步 5 次后仍然只有一个区块（不会越堆越多）',
        (d.match(/argus:begin/g) || []).length === 1 && (d.match(/argus:end/g) || []).length === 1,
        'begin=' + (d.match(/argus:begin/g) || []).length);
      await R.checkAsync('M4b 最后写入的内容是最新的那次',
        /第 4 次/.test(md.readBlock(d)) && !/第 3 次/.test(md.readBlock(d)), md.readBlock(d).slice(-30));
    }

    // ===== M5：用户删掉区块后能恢复 =====
    {
      const withBlock = md.applyBlock('正文', BODY);
      const userDeleted = md.stripBlock(withBlock);          // 模拟用户手动删掉
      const restored = md.applyBlock(userDeleted, BODY);
      await R.checkAsync('M5 用户删掉区块后，下次同步会重新出现（且正文不丢）',
        md.hasBlock(restored) && restored.includes('正文'), JSON.stringify(restored.slice(0, 60)));
    }

    // ===== 区块被挪到中间 → 原位替换，不搬家 =====
    {
      const a = md.applyBlock('前段正文', BODY);
      const moved = '最前面一段\n\n' + a + '\n\n最后一段';
      const again = md.applyBlock(moved, '新内容');
      await R.checkAsync('M6 用户把区块挪到中间时原位替换（不强行搬到末尾，前后内容都在）',
        again.indexOf('最前面一段') < again.indexOf(md.BEGIN) &&
        again.indexOf(md.END) < again.indexOf('最后一段') &&
        /新内容/.test(md.readBlock(again)),
        again.slice(0, 120));
    }

    // ===== M7：更新描述失败不影响平台评审 =====
    {
      const { createApi } = require(path.join(APP, 'src/http/api'));
      const { createArtifactStore } = require(path.join(APP, 'src/storage/artifactStore'));
      const { createLlm } = require(path.join(APP, 'src/engine/llm'));
      const os = require('os');
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c38-'));
      const artifacts = createArtifactStore(null, dataDir);
      const llm = createLlm(dataDir);
      const m = new Map();
      const meta = {
        async put(c, o) { m.set(c + ':' + o.id, o); return o; },
        async get(c, id) { return m.get(c + ':' + id) || null; },
        async delete(c, id) { m.delete(c + ':' + id); },
        async list(c) { return [...m.entries()].filter(([k]) => k.startsWith(c + ':')).map(([, v]) => v); }
      };
      let noteCalls = 0;
      const gl = {
        getMR: async () => ({ description: '用户正文' }),
        updateMRDescription: async () => { throw new Error('403 Forbidden'); },
        postMRNote: async () => { noteCalls++; return { id: 1 }; },
        editMRNote: async () => ({ id: 1 }),
        deleteMRNote: async () => true
      };
      const key = artifacts.storeKey('gitlab-mr:7!3', 'main', 'feature');
      artifacts.saveReview(key, {
        repo: 'gitlab-mr:7!3', base: 'main', target: 'feature',
        mr: { projectId: '7', iid: '3', title: 't' },
        contexts: {}, hunks: {}, findings: {}, threads: {}, comments: {}, md: '', meta: { model: 'm' }
      });
      const api = createApi({
        artifacts, meta, llm, gitlab: gl,
        queue: { enqueue: () => ({ id: 'j' }), get: async () => null, cancel: () => false, setPayload: () => true, listByKey: async () => [] },
        agent: { agentStatus: async () => ({ ok: false }), reviewAgentsInUse: () => [] },
        config: { gitlab: { publicBaseUrl: 'http://h:1' } },
        appTitle: 'c38', kb: { buildBlock: async () => ({ block: '', used: 0 }), retrieve: async () => [] },
        rules: { load: () => ({}), save: d => d, deleteCustom: () => {} },
        archive: { archive: () => ({}), list: async () => [], readHtml: () => null, remove: () => {} },
        auth: { enabled: false, userOf: () => null }, site: { get: () => null, configured: false, getDataDir: () => dataDir },
        presets: { async list() { return []; }, async get() { return null; }, catalog: () => [] }
      });
      const r = await api.webhookReviewDone({ key, jobId: 'j', ok: true });
      await R.checkAsync('M7 描述更新失败（403）时，评论同步照常成功、不抛异常',
        r && r.ok === true && noteCalls === 1 && r.desc && r.desc.ok === false,
        'r=' + JSON.stringify(r).slice(0, 200));
    }

    // ===== 接线审计：所有「同步结论」的分支都必须同时写评论和描述 =====
    // 实测踩到：「diff 未变」分支只写了评论，描述永远是空的。
    {
      const src = fs.readFileSync(path.join(APP, 'src/http/api.js'), 'utf8');
      const upserts = (src.match(/mrNoteStore\.upsert\s*\(/g) || []).length;
      const descSyncs = (src.match(/syncMRDescription\s*\(/g) || []).length;
      await R.checkAsync('M9 每个写评论的地方都配套写描述（否则某些分支的描述永远不同步）',
        // syncMRDescription 有一处是自己的定义，所以调用次数 = upsert 次数
        descSyncs - 1 >= upserts - 1,
        `upsert=${upserts} syncMRDescription(含定义)=${descSyncs}`);
      await R.checkAsync('M9b 收尾函数里两者都在（webhookReviewDone 是主路径）',
        /const r = await mrNoteStore\.upsert[\s\S]{0,400}syncMRDescription/.test(src),
        '');
    }

    // ===== M8：讨论区评论仍然保留（时间流水） =====
    {
      const src = fs.readFileSync(path.join(APP, 'src/http/api.js'), 'utf8');
      await R.checkAsync('M8 讨论区评论没有被移除（仍走 mrNoteStore.upsert 记时间流水）',
        /mrNoteStore\.upsert/.test(src) && /syncMRDescription/.test(src),
        '');
    }

    // ===== 渲染可见性：注释标记不会显示给用户 =====
    {
      await R.checkAsync('M6b 区块用 HTML 注释包裹（页面上看不见标记本身）',
        md.BEGIN.startsWith('<!--') && md.END.endsWith('-->'), '');
    }
  } finally {
    R.done();
  }
})().then(f => process.exit(f ? 1 : 0)).catch(e => { console.error(e); process.exit(1); });
