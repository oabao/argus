// 文档完整性校验：清单存在性 + 功能覆盖度（特性关键词必须在某篇文档出现）
'use strict';
const fs = require('fs');
const path = require('path');
const DOCS = path.join(__dirname, '../public/docs');

const manifest = JSON.parse(fs.readFileSync(path.join(DOCS, 'index.json'), 'utf8'));
let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.error('  ✗ ' + name + (extra ? ' —— ' + extra : '')); }
};

// 1. 清单内每个文件存在且非空
const corpus = {};
for (const g of manifest.groups) {
  for (const d of g.docs) {
    const p = path.join(DOCS, d.file);
    const exists = fs.existsSync(p);
    ok('文件存在：' + d.file, exists);
    if (!exists) continue;
    const text = fs.readFileSync(p, 'utf8');
    corpus[d.file] = text;
    ok('内容非空（>500 字）：' + d.file, text.length > 500, '仅 ' + text.length + ' 字');
    ok('有一级标题：' + d.file, /^# .+$/m.test(text));
  }
}
const all = Object.values(corpus).join('\n');
// 文件名也作为引用入口检查
ok('manifest 至少 10 篇', manifest.groups.reduce((n, g) => n + g.docs.length, 0) >= 10);

// 2. 功能覆盖度：每个特性关键词必须在全部文档语料中出现
const FEATURES = [
  // 核心流程
  ['创建所有者账号', '首次引导/初始化'], ['登录', '登录体系'], ['站点工作目录', '工作目录'],
  ['浏览', '浏览选目录'], ['Git 地址', 'Git 克隆'], ['拉取更新', '拉取更新'],
  ['base', 'base/target 分支'], ['行内', '行内视图'], ['左右双视图', '左右双视图'],
  ['懒加载', '大 diff 懒加载'], ['状态徽章', '文件状态 A/M/D/R'], ['历史记录', '历史记录'],
  // AI 说明
  ['模型直连', '模型直连模式'], ['code agent', '本地 agent 模式'], ['成本预估', '成本预估'],
  ['二次确认', '高成本二次确认'], ['只补缺失', '范围-只补缺失'], ['全部重新生成', '范围-全部重新'],
  ['锚点', '锚点增量'], ['断点续跑', '断点续跑'], ['追问', '说明卡追问'], ['划词', '划词分析'],
  // 流程图
  ['流程图', '改动流程图'], ['调用链', '代码调用链'], ['业务链路', '业务链路'],
  ['额度预估', '流程图额度预估'], ['自动跳过', '测试文件跳过'],
  ['文档改动也生成流程图', '文档流程图开关'], ['文档更新', '文档流程图含义'],
  // 评审发现
  ['评审发现', 'Findings'], ['blocker', '严重度'], ['置信度', '置信度'], ['契约校验', '契约校验'],
  ['采纳', '采纳'], ['驳回', '驳回'], ['人守门', '人守门'], ['并行', '并行评审'],
  ['detectedBy', '来源标注'], ['仲裁', 'LLM 仲裁'], ['评审规则', '规则库'], ['自定义规则', '自定义规则'],
  // 协作
  ['@', '@ 提及'], ['resolve', '解决线程'], ['知识库', '知识库'], ['AI 草稿', 'AI 草稿标记'],
  // GitLab / 报告 / 团队
  ['GitLab', 'GitLab 集成'], ['回写', '回写评论'], ['Webhook', 'Webhook'], ['幂等', 'Webhook 幂等'],
  ['归档', '报告归档'], ['讨论纪要', '讨论纪要'], ['模型透明度', '模型透明度'],
  ['viewer', '角色 viewer'], ['owner', '角色 owner'], ['scrypt', '口令散列'],
  ['v1', 'v1 迁移'], ['S3', 'S3 企业组件'], ['Redis', 'Redis 队列'], ['CRV_HOST', '监听地址（Linux 部署）'],
  ['--check', '启动前自检'], ['npmmirror', '国内镜像'], ['HTTPS_PROXY', '企业代理'],
  ['/api/version', '版本自报'],
  ["--dir", 'agent 参数兼容降级'], ['too many arguments', '参数个数不兼容'], ['csc', 'cs / csc 两种 CLI 分流'],
  ['WebFetch', '内网预检失败'], ['未返回', 'hunk 未返回说明'], ['Unexpected token', '模型端点返回 HTML 排查'],
  ['Input must be provided', 'csc 提示词经 stdin'],
  ['--allowedTools=', '可变长选项改等号形式'], ['隐藏选项', '--allowedTools 不在 --help'],
  ['bare', 'bare 开关（最保守参数形态）'],
  ['测试模型', '模型连通性测试'], ['/api/llm/test', '连通性测试接口'], ['逐文件', '逐文件落盘'],
  ['两行布局', '评审栏两行布局'], ['更多', '「更多」菜单收纳低频操作'],
  ['关联强弱', '调用链按关联强弱配色'], ['直接调用方', '调用链分层带'],
  ['调用链深度', '按实际深度分层（不再固定 2 层）'], ['未画出', '超上限显式标注'],
  ['点击节点', '点击节点看代码'], ['右侧', '代码抽屉在右侧'], ['高亮', '高亮代码块'],
  ['复制位置', '复制文件:行位置'], ['导出件', '导出件降级提示'],
  ['展开完整代码', '抽屉内展开完整代码'], ['只搜当前文件', '搜索范围（只搜当前文件）'],
  ['函数声明行优先', '搜索按函数声明置顶'], ['回到改动行', '回到高亮锚点'],
  ['只看声明', '搜索只保留声明行'],
  ['展开查看', '未画出节点可展开'], ['已画出部分的深度', '深度口径说明'],
  ['临时检出', '本地 agent 读目标提交（临时检出）'], ['未跟踪文件', '未跟踪文件不算脏'],
  ['git show', '抽屉从对象库读源码（与临时检出无关）'],
  ['点击钉住', '说明卡点击钉住'], ['输入「删除」二字', '清除记录需确认'],
  ['请求超时，点击重试', '请求超时原地重试'], ['这两个分支没有差异', '空差异空状态'],
  ['路径穿越', '产物 key 防路径穿越'],
  ['停止', '任务停止按钮'],
  // 入口
  ['文档', '文档入口（导航）'], ['页脚', '页脚（联系方式）']
];
for (const [kw, label] of FEATURES) {
  ok('覆盖：' + label + '（' + kw + '）', all.includes(kw), '所有文档均未提及');
}

// 3. markdown 语法只含查看器支持的元素
for (const [file, text] of Object.entries(corpus)) {
  ok('无 HTML 标签：' + file, !/<(div|span|img|br)\b/.test(text));
  ok('无未闭合代码块：' + file, (text.match(/^```/gm) || []).length % 2 === 0);
}

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
