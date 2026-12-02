-- Local test harness ONLY — tiny assertion helpers, applied by run_tests.sh
-- after the migrations. Only installed in the throwaway test database.
create or replace function public.assert_true(p_cond boolean, p_msg text)
returns void
language plpgsql as $$
begin
  if p_cond is not true then
    raise exception 'ASSERT FAILED: %', p_msg;
  end if;
end;
$$;

-- Runs p_sql expecting an error; fails the case if no error is raised.
create or replace function public.assert_throws(p_sql text, p_msg text)
returns void
language plpgsql as $$
declare
  v_raised boolean := false;
  v_err text;
begin
  begin
    execute p_sql;
  exception when others then
    v_raised := true;
    v_err := sqlerrm;
  end;
  if not v_raised then
    raise exception 'ASSERT THROWS FAILED (no error raised): %', p_msg;
  end if;
end;
$$;

grant execute on function public.assert_true(boolean, text) to authenticated;
grant execute on function public.assert_throws(text, text) to authenticated;
