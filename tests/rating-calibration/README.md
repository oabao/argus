# 评级校准与变异试点

在仓库根目录运行。c70 随 checks 组执行，包含一个内存中的已知变异自检。完整变异试点按需手动运行。

```sh
node tests/checks/c70-rating-calibration.js
node scripts/rating-mutation-pilot.js
```

## 标注契约

在 `cases.js` 为每个案例提供唯一 ID、构造新输入的 `input()` 和人工核定的 `expected`。输入以 `fixture.js` 的两文件订单变更为起点，可修改证据或提供已发布的模板。预期包括总体、所有维度、可信度及按作用域标注的闸门。可追加正式问题数、来源数、处置或历史版本。运行器对差异输出案例 ID、期望及实际值。

| 案例 | 标注要点 |
| --- | --- |
| core-a-b、core-b-b | A+B、B+B 均得 B |
| plus-all、plus-one-missing | 全部适用增强证据满足得 B+；一个行为缺增强证据，代码得 B、可信度中 |
| best-independent、best-all | 测试缺独立优秀证据停在 B+；两维均有优秀证据可得 A |
| major-owned、blocker | G05 为代码及总体封顶 B；G01 将总体封顶 C 并阻断 |
| g06-key、g07-notes | 关键文件漏检或有效说明不足，维度保留 A、总体 B、可信度低 |
| unknown-min | 测试运行缺失，代码 A、测试和总体为 null、可信度不可评级 |
| voluntary-doc、mandatory-adr | 自愿文档 C 与核心 A 并存；缺必需 ADR 命中 G10，保留 A，待补验 |
| domain-separate、domain-cannot-lift | 安全维度 B 独立展示，核心总体分别为 A、C |
| comments-dedup、comment-unauthorized | 两次授权确认的一件事实归并为一个 blocker；未授权确认为候选、可信度中 |
| history-version | 1/2 说明覆盖恰好达到 v1 的 50% 阈值；v2 的 100% 阈值触发 G07。归档仍使用 v1 |

## 试点判定

脚本复制评级目录和校准所需模块到系统临时目录。先跑原始基线，再逐一替换源码，每次以独立 Node 进程加载副本。结果表列出触发差异的案例。只有比较结果不符才计 killed。基线通过且全部 killed 退出 0，有 survived 退出 1，基线失败、变异位置变化或运行异常退出 2。临时副本在结束时删除。

| 内置变异 | 预期检出的案例 |
| --- | --- |
| core-max，总体取高 | core-a-b |
| ignore-cap，忽略闸门上限 | blocker、g06-key |
| skip-plus，跳过增强证据检查 | core-b-b、plus-one-missing |
| skip-comment-auth，跳过评论确认授权 | comment-unauthorized |
| unrated-c，不可评级赋 C | unknown-min |
| include-domain，领域档位进入核心取低 | domain-separate |

该试点度量这六类评级逻辑变更能否被样例捕获。完整验证还包括 c68 的既有契约、c69 的真实回环 SMTP 和 API、评级 UI、角色矩阵与仓库守卫。TLS 用例的证书与私钥为专用回环测试夹具，仅在测试客户端的单次连接中显式信任。
