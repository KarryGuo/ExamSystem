/** 考试口令生成规则（R-09）：6 位，去除易混字符 O/0/I/1 */
export const ACCESS_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const ACCESS_CODE_LENGTH = 6;

export function generateAccessCode(random: (max: number) => number = (max) => Math.floor(Math.random() * max)): string {
  let out = '';
  for (let i = 0; i < ACCESS_CODE_LENGTH; i += 1) {
    out += ACCESS_CODE_ALPHABET[random(ACCESS_CODE_ALPHABET.length)];
  }
  return out;
}

export function isValidAccessCode(code: string): boolean {
  if (code.length !== ACCESS_CODE_LENGTH) return false;
  return [...code].every((c) => ACCESS_CODE_ALPHABET.includes(c));
}

/** 姓名归一化：NFKC + 去首尾空白 + 去除所有空白（防全角/半角与空格导致误判） */
export function normalizeName(name: string): string {
  return String(name ?? '')
    .normalize('NFKC')
    .replace(/\s+/g, '')
    .trim();
}

/** 准考证号归一化：NFKC + 大写 + 去空白 */
export function normalizeTicket(ticket: string): string {
  return String(ticket ?? '')
    .normalize('NFKC')
    .replace(/\s+/g, '')
    .toUpperCase()
    .trim();
}

/** 日志脱敏：准考证号只显示后 4 位 */
export function maskTicket(ticket: string): string {
  const t = String(ticket ?? '');
  if (t.length <= 4) return '****';
  return `${'*'.repeat(t.length - 4)}${t.slice(-4)}`;
}
