-- 公开成绩查询：限流与查询审计（IP 仅保存哈希）
CREATE TABLE IF NOT EXISTS public_score_queries (
  id uuid PRIMARY KEY,
  school_id uuid,
  exam_id uuid,
  ticket_no text,
  ip_hash text NOT NULL,
  user_agent text,
  -- ok / mismatch / locked / not_published / expired / no_attempt / unavailable
  outcome text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_score_queries_ticket ON public_score_queries(ticket_no, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_score_queries_ip ON public_score_queries(ip_hash, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_score_queries_created ON public_score_queries(created_at DESC);
