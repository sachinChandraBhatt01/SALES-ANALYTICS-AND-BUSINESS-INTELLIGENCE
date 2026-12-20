--  File 2 of 4:  VIEWS  (saved SELECT queries that behave like read-only tables)
--
--  Why views?  The same JOIN / GROUP BY is needed in many places. A view writes it once,
--  gives it a name, and hides the join complexity from everyone who uses it.
--  Every view carries dataset_id so you can always filter:  WHERE dataset_id = 1
-- 1. Sales with readable names instead of ids (the "everything joined" view)
CREATE OR REPLACE VIEW v_sales_detail AS
SELECT s.sale_id, s.dataset_id, d.user_id,
       s.order_ref, s.order_date,
       p.name  AS product,
       c.name  AS category,
       r.name  AS region,
       cu.name AS customer,
       s.quantity, s.unit_price, s.revenue, s.cost, s.profit, s.discount_pct, s.is_return
FROM sales s
JOIN datasets d            ON d.dataset_id    = s.dataset_id
LEFT JOIN products   p     ON p.product_id    = s.product_id
LEFT JOIN categories c     ON c.category_id   = s.category_id
LEFT JOIN regions    r     ON r.region_id     = s.region_id
LEFT JOIN customers  cu    ON cu.customer_id  = s.customer_id;

-- 2. Headline numbers of every dataset, calculated live from the sales rows
--    (the app compares these with the numbers Python calculated: "Verify with SQL")
CREATE OR REPLACE VIEW v_dataset_live_kpis AS
SELECT s.dataset_id,
       COUNT(*)                                              AS row_count,
       ROUND(SUM(s.revenue), 2)                              AS total_revenue,
       -- orders = distinct order numbers; when the file had no order number every row counts as one order
       CASE WHEN COUNT(s.order_ref) = 0 THEN COUNT(*) ELSE COUNT(DISTINCT s.order_ref) END AS total_orders,
       ROUND(SUM(s.revenue) / NULLIF(CASE WHEN COUNT(s.order_ref) = 0 THEN COUNT(*) ELSE COUNT(DISTINCT s.order_ref) END, 0), 2) AS avg_order_value,
       ROUND(SUM(s.profit), 2)                               AS total_profit,
       ROUND(100 * SUM(s.profit) / NULLIF(SUM(s.revenue), 0), 2) AS profit_margin_pct,
       COUNT(DISTINCT s.customer_id)                         AS unique_customers,
       COUNT(DISTINCT s.product_id)                          AS unique_products,
       MIN(s.order_date)                                     AS first_order_date,
       MAX(s.order_date)                                     AS last_order_date
FROM sales s
GROUP BY s.dataset_id;

-- 3. Revenue per month
CREATE OR REPLACE VIEW v_monthly_sales AS
SELECT s.dataset_id,
       DATE_TRUNC('month', s.order_date)::date AS month_start,
       ROUND(SUM(s.revenue), 2)  AS revenue,
       ROUND(SUM(s.profit), 2)   AS profit,
       COUNT(*)                  AS sales_rows,
       COUNT(DISTINCT s.order_ref) AS orders
FROM sales s
WHERE s.order_date IS NOT NULL
GROUP BY s.dataset_id, DATE_TRUNC('month', s.order_date)::date;

-- 4. Product performance: revenue, margin, share of total and rank
CREATE OR REPLACE VIEW v_product_performance AS
SELECT s.dataset_id,
       p.name                                   AS product,
       ROUND(SUM(s.revenue), 2)                 AS revenue,
       ROUND(SUM(s.quantity), 2)                AS units,
       ROUND(SUM(s.profit), 2)                  AS profit,
       ROUND(100 * SUM(s.profit) / NULLIF(SUM(s.revenue), 0), 2) AS margin_pct,
       ROUND(100 * SUM(s.revenue) / NULLIF(SUM(SUM(s.revenue)) OVER (PARTITION BY s.dataset_id), 0), 2) AS revenue_share_pct,
       RANK() OVER (PARTITION BY s.dataset_id ORDER BY SUM(s.revenue) DESC) AS revenue_rank
FROM sales s
JOIN products p ON p.product_id = s.product_id
GROUP BY s.dataset_id, p.product_id, p.name;

-- 5. Category performance
CREATE OR REPLACE VIEW v_category_performance AS
SELECT s.dataset_id,
       c.name                                   AS category,
       ROUND(SUM(s.revenue), 2)                 AS revenue,
       ROUND(SUM(s.profit), 2)                  AS profit,
       ROUND(100 * SUM(s.profit) / NULLIF(SUM(s.revenue), 0), 2) AS margin_pct,
       ROUND(100 * SUM(s.revenue) / NULLIF(SUM(SUM(s.revenue)) OVER (PARTITION BY s.dataset_id), 0), 2) AS revenue_share_pct,
       RANK() OVER (PARTITION BY s.dataset_id ORDER BY SUM(s.revenue) DESC) AS revenue_rank
FROM sales s
JOIN categories c ON c.category_id = s.category_id
GROUP BY s.dataset_id, c.category_id, c.name;

-- 6. Region performance
CREATE OR REPLACE VIEW v_region_performance AS
SELECT s.dataset_id,
       r.name                                   AS region,
       ROUND(SUM(s.revenue), 2)                 AS revenue,
       ROUND(SUM(s.profit), 2)                  AS profit,
       ROUND(100 * SUM(s.profit) / NULLIF(SUM(s.revenue), 0), 2) AS margin_pct,
       ROUND(100 * SUM(s.revenue) / NULLIF(SUM(SUM(s.revenue)) OVER (PARTITION BY s.dataset_id), 0), 2) AS revenue_share_pct,
       RANK() OVER (PARTITION BY s.dataset_id ORDER BY SUM(s.revenue) DESC) AS revenue_rank
FROM sales s
JOIN regions r ON r.region_id = s.region_id
GROUP BY s.dataset_id, r.region_id, r.name;

-- 7. Customer value: how much, how often, how recently
CREATE OR REPLACE VIEW v_customer_value AS
SELECT s.dataset_id,
       cu.name                                  AS customer,
       COUNT(DISTINCT s.order_ref)              AS orders,
       ROUND(SUM(s.revenue), 2)                 AS revenue,
       MIN(s.order_date)                        AS first_order_date,
       MAX(s.order_date)                        AS last_order_date,
       (MAX(s.order_date) - MIN(s.order_date))  AS days_active
FROM sales s
JOIN customers cu ON cu.customer_id = s.customer_id
GROUP BY s.dataset_id, cu.customer_id, cu.name;

-- 8. The library: one row per dataset with the KPIs of its first ("initial") analysis
DROP VIEW IF EXISTS v_dataset_library;
CREATE OR REPLACE VIEW v_dataset_library AS
SELECT d.dataset_id, d.user_id, d.name, d.source_type, d.original_filename,
       d.rows_uploaded, d.rows_analyzed, d.date_from, d.date_to,
       d.created_at, d.last_opened_at, d.run_count,
       r.total_revenue, r.total_orders, r.avg_order_value, r.total_profit, r.profit_margin_pct,
       r.unique_customers, r.unique_products, r.health_score,
       (SELECT COUNT(*) FROM reports  rp WHERE rp.dataset_id = d.dataset_id) AS report_count
FROM datasets d
LEFT JOIN analysis_runs r
       ON r.run_id = (SELECT MIN(r2.run_id) FROM analysis_runs r2
                      WHERE r2.dataset_id = d.dataset_id AND r2.run_type = 'initial');

-- 9. Per-user totals (the strip at the top of "My Library")
DROP VIEW IF EXISTS v_user_library;
CREATE OR REPLACE VIEW v_user_library AS
SELECT u.user_id, u.full_name,
       (SELECT COUNT(*)            FROM datasets d  WHERE d.user_id  = u.user_id) AS datasets,
       (SELECT COALESCE(SUM(d.rows_analyzed), 0) FROM datasets d WHERE d.user_id = u.user_id) AS rows_stored,
       (SELECT COUNT(*)            FROM analysis_runs r WHERE r.user_id = u.user_id) AS analyses,
       (SELECT COUNT(*)            FROM reports rp  WHERE rp.user_id = u.user_id) AS reports
FROM users u;
