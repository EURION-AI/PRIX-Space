-- A unique GitHub comment identifies the metered test request across workers.
ALTER TABLE public.audit_logs
  ADD COLUMN IF NOT EXISTS test_comment_id bigint,
  DROP CONSTRAINT IF EXISTS audit_logs_operation_type_check;
ALTER TABLE public.audit_logs ADD CONSTRAINT audit_logs_operation_type_check
  CHECK (operation_type IN ('review','fix','plan','merge','test'));
CREATE UNIQUE INDEX IF NOT EXISTS audit_logs_test_request
  ON public.audit_logs(test_comment_id) WHERE test_comment_id IS NOT NULL;
