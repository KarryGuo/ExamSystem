#!/usr/bin/env python3
"""生成验收用合成 docx 样本（虚构内容）。

覆盖：混合手工编号、Word 公式（OMML）、分值缺失与题型混排。
仅依赖标准库 zipfile，便于在 CI/沙箱重复生成。
"""
import os
import zipfile
from xml.sax.saxutils import escape

OUT = os.path.join(os.path.dirname(__file__), '..', 'samples')

CONTENT_TYPES = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>'''

RELS = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>'''


def para(text, math=None):
    """普通段落；math 给定时插入一个 OMML 公式节点。"""
    run = f'<w:r><w:t xml:space="preserve">{escape(text)}</w:t></w:r>'
    if math:
        run += (
            '<m:oMath><m:r><m:t>' + escape(math) + '</m:t></m:r></m:oMath>'
        )
    return f'<w:p>{run}</w:p>'


def build(filename, paragraphs):
    body = ''.join(paragraphs)
    document = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
        'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">'
        f'<w:body>{body}<w:sectPr/></w:body></w:document>'
    )
    path = os.path.join(OUT, filename)
    with zipfile.ZipFile(path, 'w', zipfile.ZIP_DEFLATED) as z:
        z.writestr('[Content_Types].xml', CONTENT_TYPES)
        z.writestr('_rels/.rels', RELS)
        z.writestr('word/document.xml', document)
    print('generated', path)


build('numbering-mixed.docx', [
    para('验收样卷 E · 混合编号与题型'),
    para('一、选择题'),
    para('第1题 下列关于栈的说法正确的是：（4分）'),
    para('A. 先进先出'),
    para('B. 后进先出'),
    para('答案：B'),
    para('（2）队列的插入操作在（ ）进行。（4分）'),
    para('A. 队头'),
    para('B. 队尾'),
    para('答案：B'),
    para('③ 判断：循环队列可以解决假溢出。（4分）'),
    para('答案：正确'),
    para('④ 简述哈希冲突的两种解决方法。（4分）'),
    para('答案：开放定址法与链地址法。'),
])

build('formula-omml.docx', [
    para('验收样卷 F · Word 公式'),
    para('一、单项选择题（每题 10 分）'),
    para('1. 已知函数 ', math='f(x)=x^2+1'),
    para('A. 1'),
    para('B. 2'),
    para('C. 3'),
    para('D. 4'),
    para('答案：B'),
    para('2. 计算定积分 ', math='\\int_0^1 x dx'),
    para('A. 1/2'),
    para('B. 1'),
    para('答案：A'),
])
