/**
 * R-27 解析准确率验收（合成样本）
 *
 * 指标口径：
 * - 切题准确率 = 命中预期题干的题数 / 预期题数（同时校验题数一致）
 * - 题型识别准确率 = 题型正确的题数 / 预期题数
 * - 单卷人工修正 = 基线 20s + 缺失分值 20s/题 + 题型错误 15s/题 + 缺失题干 45s/题
 *
 * 真实教师试卷到位后需用同一脚本补测；本脚本只使用虚构合成内容。
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { parsePaperText } from '../../apps/api/src/services/parser.ts';

type Expected = { anchor: string; type: string; score: number };
type Paper = { id: string; label: string; text: string; expected: Expected[] };

const option4 = (a: string, b: string, c: string, d: string) =>
  `A. ${a}\nB. ${b}\nC. ${c}\nD. ${d}\n`;

const PAPERS: Paper[] = [
  {
    id: 'C1',
    label: '标准卷：分节 + 分值 + 答案/解析',
    text: `一、单项选择题（每题 10 分）
1. 顺序表的存储地址计算方式是
${option4('LOC(a1)+i×L', 'LOC(a1)+(i-1)×L', 'LOC(a1)+(i+1)×L', 'LOC(a1)+i')}答案：B
2. 栈的操作特点是
${option4('先进先出', '后进先出', '随机存取', '双端插入')}答案：B
二、多项选择题（每题 10 分）
3. 下列属于线性结构的有
${option4('数组', '链表', '二叉树', '栈')}答案：A、B、D
三、判断题（每题 5 分）
4. 队列允许在队尾插入、在队头删除。
答案：正确
四、填空题（每题 10 分）
5. 二叉树中度为 0 的结点称为____；深度为 4 的满二叉树共有____个结点。
答案：叶子结点；15
五、简答题（每题 15 分）
6. 简述快速排序的基本思想。
答案：选取基准元素，递归划分后合并。
`,
    expected: [
      { anchor: '顺序表的存储地址', type: 'single', score: 10 },
      { anchor: '栈的操作特点', type: 'single', score: 10 },
      { anchor: '线性结构', type: 'multiple', score: 10 },
      { anchor: '队尾插入', type: 'judge', score: 5 },
      { anchor: '度为 0 的结点', type: 'fill', score: 10 },
      { anchor: '快速排序的基本思想', type: 'analysis', score: 15 },
    ],
  },
  {
    id: 'C2',
    label: '手工编号 1、/（2）/②/④，题型混排',
    text: `一、选择题
1、链表结点之间的逻辑关系通过（ ）表示。（5分）
A、数组下标
B、指针
C、索引
D、散列
答案：B
（2）具有 n 个结点的完全二叉树深度为（ ）。（5分）
A、⌊log2 n⌋+1
B、n/2
C、n-1
D、2n
答案：A
② 已知 f(n)=n²+3n+2，则 f(n)=O(____)。（5分，填空题）
答案：n²
④ 判断：循环队列可以解决顺序队列的假溢出问题。（5分）
答案：正确
`,
    expected: [
      { anchor: '链表结点', type: 'single', score: 5 },
      { anchor: '完全二叉树深度', type: 'single', score: 5 },
      { anchor: 'f(n)=n²', type: 'fill', score: 5 },
      { anchor: '循环队列', type: 'judge', score: 5 },
    ],
  },
  {
    id: 'C3',
    label: '分值缺失（不得默认 5 分）',
    text: `一、单项选择题
1. 平均时间复杂度为 O(n log n) 的排序算法是：
${option4('冒泡排序', '快速排序', '插入排序', '选择排序')}答案：B
2. 下列属于队列特点的是：
${option4('先进先出', '后进先出', '随机访问', '不能删除')}答案：A
二、判断题
3. 二叉树每个结点最多有两个子结点。
答案：正确
三、简答题
4. 简述哈希表冲突的两种常用解决方法。
答案：开放定址法与链地址法。
`,
    expected: [
      { anchor: 'O(n log n)', type: 'single', score: 0 },
      { anchor: '队列特点', type: 'single', score: 0 },
      { anchor: '两个子结点', type: 'judge', score: 0 },
      { anchor: '哈希表冲突', type: 'analysis', score: 0 },
    ],
  },
  {
    id: 'C4',
    label: '“第 N 题”编号',
    text: `一、判断题
第1题 循环队列可以解决假溢出。
答案：正确
第2题 栈是先进先出。
答案：错误
第3题 完全二叉树可以用顺序存储。
答案：正确
第4题 快速排序最坏时间复杂度为 O(n²)。
答案：正确
`,
    expected: [
      { anchor: '循环队列', type: 'judge', score: 0 },
      { anchor: '栈是先进先出', type: 'judge', score: 0 },
      { anchor: '完全二叉树', type: 'judge', score: 0 },
      { anchor: '快速排序', type: 'judge', score: 0 },
    ],
  },
  {
    id: 'C5',
    label: '同一章节内混排单选/多选/填空/判断/简答',
    text: `一、混合题（每题 6 分）
1. 下列关于数组的说法正确的是
${option4('可随机访问', '只能顺序访问', '不能扩容', '不能删除')}答案：A
2. （多选）下列属于线性结构的有
${option4('数组', '链表', '二叉树', '栈')}答案：A、B、D
3. 填空题：栈的插入操作称为____。
答案：入栈
4. 判断：队列是先进先出结构。
答案：正确
5. 简答：说明栈与队列的主要区别。
答案：栈后进先出，队列先进先出。
`,
    expected: [
      { anchor: '数组的说法', type: 'single', score: 6 },
      { anchor: '线性结构', type: 'multiple', score: 6 },
      { anchor: '插入操作称为', type: 'fill', score: 6 },
      { anchor: '先进先出结构', type: 'judge', score: 6 },
      { anchor: '主要区别', type: 'analysis', score: 6 },
    ],
  },
  {
    id: 'C6',
    label: '圈号编号 ①-⑥',
    text: `一、单项选择题（每题 3 分）
① 线性表采用顺序存储时，逻辑相邻的元素物理位置
${option4('一定相邻', '一定不相邻', '可能相邻', '无关')}答案：A
② 栈的插入和删除操作在
${option4('栈底', '栈顶', '任意位置', '队尾')}答案：B
③ 队列的删除操作在
${option4('队头', '队尾', '任意位置', '栈顶')}答案：A
④ 完全二叉树的结点编号从
${option4('0 开始', '1 开始', '2 开始', '任意')}答案：B
⑤ 哈希表解决冲突的方法不包括
${option4('开放定址', '链地址', '再哈希', '递归下降')}答案：D
⑥ 图的深度优先遍历通常借助
${option4('栈', '队列', '堆', '树')}答案：A
`,
    expected: [
      { anchor: '顺序存储', type: 'single', score: 3 },
      { anchor: '栈的插入', type: 'single', score: 3 },
      { anchor: '队列的删除', type: 'single', score: 3 },
      { anchor: '结点编号', type: 'single', score: 3 },
      { anchor: '解决冲突', type: 'single', score: 3 },
      { anchor: '深度优先', type: 'single', score: 3 },
    ],
  },
  {
    id: 'C7',
    label: '章节“每小题 N 分”统一下发分值',
    text: `一、单项选择题（每小题 2 分，共 10 分）
1. 下列属于物理结构的是
${option4('顺序结构', '线性结构', '树形结构', '图结构')}答案：A
2. 算法的时间复杂度取决于
${option4('问题规模', '变量名', '注释', '缩进')}答案：A
3. 下列属于逻辑结构的是
${option4('集合', '顺序表', '链表', '哈希表')}答案：A
4. 递归算法必须包含
${option4('终止条件', '循环', '数组', '指针')}答案：A
5. 下列排序算法中稳定的是
${option4('冒泡排序', '快速排序', '选择排序', '堆排序')}答案：A
`,
    expected: [
      { anchor: '物理结构', type: 'single', score: 2 },
      { anchor: '时间复杂度取决于', type: 'single', score: 2 },
      { anchor: '逻辑结构', type: 'single', score: 2 },
      { anchor: '递归算法', type: 'single', score: 2 },
      { anchor: '稳定的是', type: 'single', score: 2 },
    ],
  },
  {
    id: 'C8',
    label: '全角括号编号（1）-（5）',
    text: `一、判断题（每题 4 分）
（1）栈是先进先出的线性表。
答案：错误
（2）队列是先进先出的线性表。
答案：正确
（3）二叉树每个结点最多有两个子结点。
答案：正确
（4）哈希表的查找时间一定是 O(1)。
答案：错误
（5）图的邻接矩阵是对称矩阵。
答案：错误
`,
    expected: [
      { anchor: '栈是先进先出', type: 'judge', score: 4 },
      { anchor: '队列是先进先出', type: 'judge', score: 4 },
      { anchor: '两个子结点', type: 'judge', score: 4 },
      { anchor: '查找时间', type: 'judge', score: 4 },
      { anchor: '邻接矩阵', type: 'judge', score: 4 },
    ],
  },
  {
    id: 'C9',
    label: '分值标记带附加说明（3分，多选）',
    text: `一、选择题
1. 下列属于线性结构的有（3分，多选）
${option4('数组', '链表', '二叉树', '栈')}答案：A、B、D
2. 下列属于非线性结构的有（3分，多选）
${option4('树', '图', '数组', '链表')}答案：A、B
3. 下列属于顺序存储优点的有（3分，多选）
${option4('随机访问', '空间连续', '插入快', '删除快')}答案：A、B
4. 下列属于链式存储优点的有（3分，多选）
${option4('插入删除快', '空间动态', '随机访问', '下标访问')}答案：A、B
`,
    expected: [
      { anchor: '线性结构', type: 'multiple', score: 3 },
      { anchor: '非线性结构', type: 'multiple', score: 3 },
      { anchor: '顺序存储优点', type: 'multiple', score: 3 },
      { anchor: '链式存储优点', type: 'multiple', score: 3 },
    ],
  },
  {
    id: 'C10',
    label: '10 题综合卷（编号/分值/题型全覆盖）',
    text: `一、单项选择题（每题 2 分）
1. 下列属于顺序存储特点的是
${option4('随机访问', '插入快', '空间分散', '指针多')}答案：A
2. 下列属于链式存储特点的是
${option4('插入快', '随机访问', '空间连续', '下标访问')}答案：A
3. 栈的特点是
${option4('后进先出', '先进先出', '随机存取', '双端插入')}答案：A
4. 队列的特点是
${option4('先进先出', '后进先出', '随机存取', '双端删除')}答案：A
5. 完全二叉树的深度为
${option4('⌊log2 n⌋+1', 'n/2', 'n-1', '2n')}答案：A
二、多项选择题（每题 3 分）
6. 下列属于线性结构的有
${option4('数组', '链表', '树', '图')}答案：A、B
7. 下列属于图存储结构的有
${option4('邻接矩阵', '邻接表', '顺序表', '栈')}答案：A、B
三、判断题（每题 1 分）
8. 栈和队列都是线性结构。
答案：正确
9. 二叉树是线性结构。
答案：错误
四、简答题（每题 5 分）
10. 简述深度优先遍历与广度优先遍历的区别。
答案：深度优先借助栈，广度优先借助队列。
`,
    expected: [
      { anchor: '顺序存储特点', type: 'single', score: 2 },
      { anchor: '链式存储特点', type: 'single', score: 2 },
      { anchor: '栈的特点', type: 'single', score: 2 },
      { anchor: '队列的特点', type: 'single', score: 2 },
      { anchor: '完全二叉树的深度', type: 'single', score: 2 },
      { anchor: '线性结构', type: 'multiple', score: 3 },
      { anchor: '图存储结构', type: 'multiple', score: 3 },
      { anchor: '都是线性结构', type: 'judge', score: 1 },
      { anchor: '二叉树是线性结构', type: 'judge', score: 1 },
      { anchor: '深度优先遍历', type: 'analysis', score: 5 },
    ],
  },
];

const results = [];
let expectedTotal = 0;
let segmented = 0;
let typeCorrect = 0;
for (const p of PAPERS) {
  const parsed = parsePaperText(p.text);
  expectedTotal += p.expected.length;
  const rows = p.expected.map((e, i) => {
    const got = parsed[i];
    const seg = Boolean(got && got.stem.includes(e.anchor) && parsed.length === p.expected.length);
    const typeOk = Boolean(got && got.type === e.type);
    const scoreOk = Boolean(got && Number(got.score) === e.score);
    if (seg) segmented += 1;
    if (typeOk) typeCorrect += 1;
    return {
      no: i + 1,
      anchor: e.anchor,
      expectedType: e.type,
      actualType: got?.type ?? null,
      expectedScore: e.score,
      actualScore: got?.score ?? null,
      stem: got?.stem?.slice(0, 40) ?? null,
      segmented: seg,
      typeOk,
      scoreOk,
    };
  });
  const missingScoreFields = rows.filter((r) => r.expectedScore === 0).length;
  const wrongTypes = rows.filter((r) => !r.typeOk).length;
  const missingStems = rows.filter((r) => !r.segmented).length;
  const correctionSec = 20 + missingScoreFields * 20 + wrongTypes * 15 + missingStems * 45;
  results.push({
    id: p.id,
    label: p.label,
    expectedCount: p.expected.length,
    parsedCount: parsed.length,
    rows,
    correctionSec,
  });
  console.log(
    `${p.id} ${parsed.length}/${p.expected.length} 题，题型正确 ${rows.filter((r) => r.typeOk).length}/${p.expected.length}，修正估算 ${correctionSec}s`,
  );
}

const segmentationRate = segmented / expectedTotal;
const typeRate = typeCorrect / expectedTotal;
const maxCorrectionSec = Math.max(...results.map((r) => r.correctionSec));
const thresholds = { segmentation: 0.95, type: 0.9, correctionSec: 300 };
const pass =
  segmentationRate >= thresholds.segmentation &&
  typeRate >= thresholds.type &&
  maxCorrectionSec <= thresholds.correctionSec;
const out = {
  generatedAt: new Date().toISOString(),
  corpus: 'acceptance/scripts/parser-accuracy.mts（全部虚构）',
  papers: results.length,
  questions: expectedTotal,
  segmentationRate,
  typeRate,
  maxCorrectionSec,
  thresholds,
  pass,
  results,
};
mkdirSync('/workspace/exam-system/acceptance/results', { recursive: true });
writeFileSync('/workspace/exam-system/acceptance/results/parser-accuracy-v08.json', JSON.stringify(out, null, 2));
console.log(
  `切题 ${(segmentationRate * 100).toFixed(1)}% / 题型 ${(typeRate * 100).toFixed(1)}% / 单卷最大修正 ${maxCorrectionSec}s → ${pass ? 'PASS' : 'FAIL'}`,
);
