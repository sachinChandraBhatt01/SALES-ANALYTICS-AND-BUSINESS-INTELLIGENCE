--  File 3 of 4:  STORED FUNCTIONS
--
--  A function is a small program that lives INSIDE the database.
--    - fn_pct_change   returns one value and can be used inside a SELECT, like ROUND().
--    - the other ones  return a TABLE of rows; you use them like a table:   SELECT * FROM fn_top_products(1, 5);
--    - fn_delete_dataset changes data (it deletes a dataset); you call it with   SELECT fn_delete_dataset(...);
--
--  The body is written in PL/pgSQL (PostgreSQL's own small programming language).
--  The body sits between $$ ... $$ so the semicolons inside it do not end the CREATE statement too early.

-- Percentage change from an old value to a new value. NULL when the old value is 0 or missing.
--   SELECT fn_pct_change(120, 100);   -->  20.00
CREATE OR REPLACE FUNCTION fn_pct_change(p_new NUMERIC, p_old NUMERIC)
RETURNS NUMERIC
LANGUAGE plpgsql IMMUTABLE
AS $$
BEGIN
  IF p_old IS NULL OR p_new IS NULL OR p_old = 0 THEN
    RETURN NULL;
  END IF;
  RETURN ROUND((p_new - p_old) / ABS(p_old) * 100, 2);
END;
$$;

-- The N best-selling products of one dataset.
--   SELECT * FROM fn_top_products(1, 5);
CREATE OR REPLACE FUNCTION fn_top_products(p_dataset_id INTEGER, p_limit INTEGER)
RETURNS TABLE (revenue_rank BIGINT, product VARCHAR, revenue NUMERIC, units NUMERIC,
               profit NUMERIC, margin_pct NUMERIC, revenue_share_pct NUMERIC)
LANGUAGE sql STABLE
AS $$
  SELECT v.revenue_rank, v.product, v.revenue, v.units, v.profit, v.margin_pct, v.revenue_share_pct
  FROM v_product_performance v
  WHERE v.dataset_id = p_dataset_id
  ORDER BY v.revenue_rank, v.product
  LIMIT p_limit;
$$;

-- Month-by-month revenue with the change against the previous month.
--   SELECT * FROM fn_monthly_growth(1);
CREATE OR REPLACE FUNCTION fn_monthly_growth(p_dataset_id INTEGER)
RETURNS TABLE (month TEXT, revenue NUMERIC, previous_month_revenue NUMERIC, growth_pct NUMERIC)
LANGUAGE sql STABLE
AS $$
  SELECT to_char(m.month_start, 'YYYY-MM'),
         m.revenue,
         LAG(m.revenue) OVER (ORDER BY m.month_start),
         fn_pct_change(m.revenue, LAG(m.revenue) OVER (ORDER BY m.month_start))
  FROM v_monthly_sales m
  WHERE m.dataset_id = p_dataset_id
  ORDER BY m.month_start;
$$;

-- Compare two date ranges of one dataset (for example this quarter against last quarter).
--   SELECT * FROM fn_compare_periods(1, '2024-01-01', '2024-03-31', '2024-04-01', '2024-06-30');
CREATE OR REPLACE FUNCTION fn_compare_periods(p_dataset_id INTEGER,
                                              p_from_a DATE, p_to_a DATE,
                                              p_from_b DATE, p_to_b DATE)
RETURNS TABLE (period_a_revenue NUMERIC, period_b_revenue NUMERIC, difference NUMERIC, change_pct NUMERIC)
LANGUAGE plpgsql STABLE
AS $$
DECLARE
  v_rev_a NUMERIC;
  v_rev_b NUMERIC;
BEGIN
  SELECT COALESCE(SUM(s.revenue), 0) INTO v_rev_a FROM sales s
   WHERE s.dataset_id = p_dataset_id AND s.order_date BETWEEN p_from_a AND p_to_a;
  SELECT COALESCE(SUM(s.revenue), 0) INTO v_rev_b FROM sales s
   WHERE s.dataset_id = p_dataset_id AND s.order_date BETWEEN p_from_b AND p_to_b;
  RETURN QUERY SELECT ROUND(v_rev_a, 2),
                      ROUND(v_rev_b, 2),
                      ROUND(v_rev_b - v_rev_a, 2),
                      fn_pct_change(v_rev_b, v_rev_a);
END;
$$;

-- Delete one dataset (and, through ON DELETE CASCADE, all its sales, runs and reports).
-- Refuses when the dataset does not belong to the given user. The application uses this function.
--   SELECT fn_delete_dataset('user-uuid', 7);
-- The error code 'P0002' is PostgreSQL's standard "no data found"; the Node server turns it into a 404.
CREATE OR REPLACE FUNCTION fn_delete_dataset(p_user_id UUID, p_dataset_id INTEGER)
RETURNS VOID
LANGUAGE plpgsql
AS $$
BEGIN
  DELETE FROM datasets WHERE dataset_id = p_dataset_id AND user_id = p_user_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Dataset not found' USING ERRCODE = 'P0002';
  END IF;
END;
$$;
