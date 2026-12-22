// tests/checks/c79-branch-labels.js —— 分支命名统一（方案 A：对比基线 / 待评审分支）
//
// 背景：主界面用「基准分支（base） / 目标分支（target）」，但 GitLab 的 target branch 是合并目标
// （main），平台内部 target 实际是待评审的源分支（feature），术语方向相反容易选错。
// 本守卫锁住：界面标签、报错文案、知识库提示、MR 列表方向、文档与后端提示都统一到「对比基线 / 待评审分支」。
'use strict';
const fs = require('fs');
const path = require('path');
const H = require('../lib/harness');
const { ROOT, createRunner } = H;

const R = createRunner('分支命名统一（对比基线 / 待评审分支）');
R.begin();

const index = fs.readFileSync(path.join(ROOT, 'app/public/index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(ROOT, 'app/public/app.js'), 'utf8');
const docsDir = path.join(ROOT, 'app/public/docs');
const docsAll = fs.readdirSync(docsDir).filter(f => /\.md$/.test(f))
  .map(f => fs.readFileSync(path.join(docsDir, f), 'utf8')).join('\n');

R.check('主界面分支标签改为「对比基线（base）」「待评审分支（target）」',
  index.includes('<label>对比基线（base）</label>') &&
  index.includes('<label>待评审分支（target）</label>') &&
  !index.includes('基准分支（base）') && !index.includes('目标分支（target）') &&
  /对比基线：用于比较的旧版本；待评审分支：包含本次改动的新版本/.test(index),
  'index.html 分支标签或说明未更新');

R.check('报错与知识库提示同步使用新命名',
  appJs.includes('对比基线与待评审分支不能相同') &&
  appJs.includes('这条历史记录的对比基线与待评审分支相同') &&
  appJs.includes('请先选择待评审分支，再同步该来源') &&
  appJs.includes("state.target || '待评审分支'") &&
  !appJs.includes('基准分支与目标分支不能相同') &&
  !appJs.includes("state.target || '目标分支'"),
  'app.js 仍有旧分支文案');

R.check('工具条与 MR 列表的分支方向/提示统一为对比基线 → 待评审分支',
  appJs.includes('对比基线 ${base} → 待评审分支 ${target}') &&
  appJs.includes('title="对比基线 → 待评审分支"') &&
  /esc\(m\.target_branch\)} → \$\{esc\(m\.source_branch\)/.test(appJs),
  '工具条 tooltip 或 MR 列表方向未统一');

R.check('用户文档不再使用旧界面术语（保留 GitLab 的「MR 目标分支」说法）',
  !/基准分支/.test(docsAll) && !docsAll.replace(/MR 目标分支/g, '').includes('目标分支') &&
  docsAll.includes('对比基线 = MR 目标分支、待评审分支 = MR 源分支') &&
  docsAll.includes('待评审分支不存在'),
  '文档仍有旧分支命名');

R.check('后端用户可见提示同步更新',
  fs.readFileSync(path.join(ROOT, 'app/src/core/worktree.js'), 'utf8').includes('待评审分支') &&
  fs.readFileSync(path.join(ROOT, 'app/src/http/api.js'), 'utf8').includes("cmp('MR 目标分支'"),
  '后端提示仍为旧术语');

process.exit(R.done() ? 1 : 0);
