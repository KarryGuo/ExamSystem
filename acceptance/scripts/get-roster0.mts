import { readFileSync, writeFileSync } from 'node:fs';
import { q, closePool } from '/workspace/exam-system/apps/api/src/db.ts';

const f = JSON.parse(readFileSync('/tmp/acc-v08/fixtures.json', 'utf8'));
const [row] = await q('SELECT name, ticket_no FROM exam_rosters WHERE exam_id = $1 ORDER BY ticket_no LIMIT 1', [f.capacity.cap500.examId]);
writeFileSync('/tmp/acc-v08/roster0.json', JSON.stringify(row));
console.log(row);
await closePool();
