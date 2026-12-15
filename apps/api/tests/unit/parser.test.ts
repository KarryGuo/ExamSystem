import { describe, expect, it } from 'vitest';
import { parsePaperText, toDraftQuestions } from '../../src/services/parser.js';
import { hashPassword, verifyPassword } from '../../src/password.js';
import { signLocal, verifyLocal } from '../../src/storage.js';

const SAMPLE = `数据结构期末考试
一、单项选择题（每题 5 分，共 10 分）
1. 对长度为 n 的有序顺序表进行二分查找，时间复杂度为（5分）
A. O(1)
B. O(log n)
C. O(n)
D. O(n log n)
答案：B
解析：每次折半。

2. 栈的特点是
A. 先进先出
B. 随机存取
C. 后进先出
D. 按优先级
答案：C

二、判断题（每题 5 分，共 5 分）
3. 完全二叉树的叶子结点只可能出现在最后两层。
答案：对

三、分析题（每题 20 分，共 20 分）
4. 分析快速排序的最坏情况。
答案：当序列有序且取首元素为枢轴时退化为 O(n²)。
评分说明：需说明触发条件与改进方法。
`;

describe('试卷解析（R-27）', () => {
  it('按题型分节切题，保留选项、答案、解析与分值', () => {
    const parsed = parsePaperText(SAMPLE);
    expect(parsed).toHaveLength(4);
    expect(parsed[0].type).toBe('single');
    expect(parsed[0].score).toBe(5);
    expect(parsed[0].options.map((o) => o.key)).toEqual(['A', 'B', 'C', 'D']);
    expect(parsed[0].answer).toBe('B');
    expect(parsed[1].answer).toBe('C');
    expect(parsed[2].type).toBe('judge');
    expect(parsed[2].answer).toBe('T');
    expect(parsed[3].type).toBe('analysis');
    expect(parsed[3].score).toBe(20);
    expect(parsed[3].analysis).toContain('触发条件');
  });

  it('题干中出现“单选”等关键词不会误判为章节标题', () => {
    const text = `一、单项选择题（每题 5 分）
1. 下列关于单选题答题规则的说法，正确的是
A. 可以多选
B. 只能选一个
答案：B
2. 下一题
A. 甲
B. 乙
答案：A
`;
    const parsed = parsePaperText(text);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].stem).toContain('单选题答题规则');
  });

  it('缺少题号的内容不会生成题目；草稿序号连续', () => {
    const parsed = parsePaperText('一、单项选择题\n1. 第一题\nA. 甲\nB. 乙\n答案：A\n');
    const draft = toDraftQuestions(parsed);
    expect(draft).toHaveLength(1);
    expect(draft[0].no).toBe(1);
    expect(draft[0].tempId).toBe('q_1');
  });

  it('手工编号 1、/（2）/②/④ 可完整切题，并识别混排题型', () => {
    const text = `一、选择题
1、线性表采用链式存储时，结点之间的逻辑关系通过（ ）表示。（5分）
A、数组下标
B、指针
C、索引
D、散列
答案：B
（2）具有 n 个结点的完全二叉树的深度为（ ）。（5分）
A、⌊log2 n⌋+1
B、n/2
C、n-1
D、2n
答案：A
② 已知 f(n)=n²+3n+2，则 f(n)=O(____)。（5分，填空题）
答案：n²
④ 判断：循环队列可以解决顺序队列的假溢出问题。（5分）
答案：正确
`;
    const parsed = parsePaperText(text);
    expect(parsed).toHaveLength(4);
    expect(parsed.map((q) => q.type)).toEqual(['single', 'single', 'fill', 'judge']);
    expect(parsed.map((q) => q.score)).toEqual([5, 5, 5, 5]);
    expect(parsed[0].answer).toBe('B');
    expect(parsed[2].answer).toEqual(['n²']);
    expect(parsed[3].answer).toBe('T');
  });

  it('支持“第 3 题”编号', () => {
    const parsed = parsePaperText('一、判断题\n第1题 循环队列可以解决假溢出。\n答案：正确\n第2题 栈是先进先出。\n答案：错误\n');
    expect(parsed).toHaveLength(2);
    expect(parsed.map((q) => q.type)).toEqual(['judge', 'judge']);
    expect(parsed[1].answer).toBe('F');
  });

  it('分值缺失时保持 0，不默认 5 分，供校对页高亮待填', () => {
    const text = `一、单项选择题
1. 下列排序算法中平均时间复杂度为 O(n log n) 的是：
A. 冒泡排序
B. 快速排序
答案：B
2. 下列属于队列特点的是：
A. 先进先出
B. 后进先出
答案：A
`;
    const parsed = parsePaperText(text);
    expect(parsed).toHaveLength(2);
    expect(parsed.map((q) => q.score)).toEqual([0, 0]);
    const draft = toDraftQuestions(parsed);
    expect(draft.map((q) => q.score)).toEqual([0, 0]);
  });

  it('PDF 扫描件（空文本）由解析任务判定失败，不产生空题目', () => {
    expect(parsePaperText('')).toEqual([]);
  });
});

describe('密码哈希', () => {
  it('scrypt 哈希可验证且加盐不同', () => {
    const a = hashPassword('Exam@2026');
    const b = hashPassword('Exam@2026');
    expect(a).not.toBe(b);
    expect(verifyPassword('Exam@2026', a)).toBe(true);
    expect(verifyPassword('wrong', a)).toBe(false);
    expect(verifyPassword('Exam@2026', null)).toBe(false);
  });
});

describe('本地存储签名', () => {
  it('签名过期或篡改时拒绝', () => {
    const expires = Math.floor(Date.now() / 1000) + 60;
    const sig = signLocal('a/b.pdf', expires);
    expect(verifyLocal('a/b.pdf', expires, sig)).toBe(true);
    expect(verifyLocal('a/c.pdf', expires, sig)).toBe(false);
    expect(verifyLocal('a/b.pdf', expires, 'bad')).toBe(false);
    expect(verifyLocal('a/b.pdf', Math.floor(Date.now() / 1000) - 1, sig)).toBe(false);
  });
});
