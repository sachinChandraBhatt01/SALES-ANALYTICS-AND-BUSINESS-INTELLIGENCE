-- ============================================================================
--  SALES ANALYTICS AND BUSINESS INTELLIGENCE  -  ANALYSIS QUERIES  (28 ready-made queries)
--  GENERATED FILE: do not edit by hand. Edit server/sql-catalog.js and run:  npm run db:docs
--
--  The same queries are available in the app under "SQL Explorer".
--  To run them yourself in psql:
--    1. psql -U postgres -d smart_sales_db
--    2. Find your dataset number:   SELECT dataset_id, name FROM datasets;
--    3. Set it on the \set line below, then run the file:   \i database/analysis_queries.sql
--  In pgAdmin there are no psql variables: delete the \set line and replace :dataset_id with your number (Ctrl+H).
-- ============================================================================
\set dataset_id 1


-- ############################ BASICS ############################

-- 1. Headline KPIs   [SELECT, SUM, COUNT DISTINCT]
-- Question: How much did we sell, how many orders, what is the average order and the profit margin?
-- How it works: Aggregate functions (SUM, COUNT) collapse all rows of the dataset into one row. COUNT(DISTINCT order_ref) counts every order once even if it has several lines. NULLIF(x, 0) turns a zero into NULL, so a division by zero gives an empty value instead of an error (PostgreSQL stops with an error otherwise).
SELECT COUNT(*)                                       AS sales_rows,
       ROUND(SUM(revenue), 2)                         AS total_revenue,
       COUNT(DISTINCT order_ref)                      AS total_orders,
       ROUND(SUM(revenue) / NULLIF(COUNT(DISTINCT order_ref), 0), 2) AS avg_order_value,
       ROUND(SUM(profit), 2)                          AS total_profit,
       ROUND(100 * SUM(profit) / NULLIF(SUM(revenue), 0), 2) AS profit_margin_pct
FROM sales
WHERE dataset_id = :dataset_id;

-- 2. Ten biggest orders   [GROUP BY, ORDER BY, LIMIT]
-- Question: Which orders brought in the most money?
-- How it works: Rows are grouped by order number, each group is summed, and the ten largest sums are kept with ORDER BY ... DESC LIMIT 10.
SELECT order_ref,
       MIN(order_date)          AS order_date,
       COUNT(*)                 AS order_lines,
       ROUND(SUM(revenue), 2)   AS order_value
FROM sales
WHERE dataset_id = :dataset_id
  AND order_ref IS NOT NULL
GROUP BY order_ref
ORDER BY order_value DESC
LIMIT 10;

-- 3. Sales by day of the week   [to_char, EXTRACT, GROUP BY]
-- Question: On which weekdays do we sell the most?
-- How it works: EXTRACT(ISODOW ...) gives 1 for Monday ... 7 for Sunday and is used only to sort the days in calendar order; to_char(date, 'FMDay') gives the readable name.
SELECT to_char(order_date, 'FMDay') AS weekday,
       COUNT(*)                  AS sales_rows,
       ROUND(SUM(revenue), 2)    AS revenue
FROM sales
WHERE dataset_id = :dataset_id
  AND order_date IS NOT NULL
GROUP BY EXTRACT(ISODOW FROM order_date), to_char(order_date, 'FMDay')
ORDER BY EXTRACT(ISODOW FROM order_date);

-- 4. Revenue per month   [to_char, GROUP BY]
-- Question: How does revenue develop month by month?
-- How it works: to_char(order_date, 'YYYY-MM') turns every date into its month, so GROUP BY puts all days of a month into one group.
SELECT to_char(order_date, 'YYYY-MM') AS month,
       ROUND(SUM(revenue), 2)             AS revenue,
       COUNT(DISTINCT order_ref)          AS orders
FROM sales
WHERE dataset_id = :dataset_id
  AND order_date IS NOT NULL
GROUP BY to_char(order_date, 'YYYY-MM')
ORDER BY month;


-- ############################ JOINS AND GROUPING ############################

-- 5. Top 10 products by revenue   [JOIN, GROUP BY, ORDER BY, LIMIT]
-- Question: Which products earn the most?
-- How it works: The fact table sales only stores product_id. JOIN products turns the id into a name. Then GROUP BY product, SUM the revenue, sort and keep ten.
SELECT p.name                   AS product,
       ROUND(SUM(s.revenue), 2)   AS revenue,
       SUM(s.quantity)            AS units
FROM sales s
JOIN products p ON p.product_id = s.product_id
WHERE s.dataset_id = :dataset_id
GROUP BY p.product_id, p.name
ORDER BY revenue DESC
LIMIT 10;

-- 6. Five weakest products   [JOIN, ORDER BY ASC]
-- Question: Which products earn the least?
-- How it works: Same as the top-10 query with the sort turned around (ASC = smallest first).
SELECT p.name                   AS product,
       ROUND(SUM(s.revenue), 2)   AS revenue,
       SUM(s.quantity)            AS units
FROM sales s
JOIN products p ON p.product_id = s.product_id
WHERE s.dataset_id = :dataset_id
GROUP BY p.product_id, p.name
ORDER BY revenue ASC
LIMIT 5;

-- 7. Category share and margin   [JOIN, SUM OVER ()]
-- Question: How big is each category and how profitable is it?
-- How it works: SUM(SUM(revenue)) OVER () adds up the category totals again to get the grand total, so each category's share of the whole can be calculated in the same query.
SELECT c.name                                              AS category,
       ROUND(SUM(s.revenue), 2)                             AS revenue,
       ROUND(100 * SUM(s.revenue) / NULLIF(SUM(SUM(s.revenue)) OVER (), 0), 2) AS share_pct,
       ROUND(100 * SUM(s.profit)  / NULLIF(SUM(s.revenue), 0), 2) AS margin_pct
FROM sales s
JOIN categories c ON c.category_id = s.category_id
WHERE s.dataset_id = :dataset_id
GROUP BY c.category_id, c.name
ORDER BY revenue DESC;

-- 8. Regions above the average region   [HAVING, SUBQUERY]
-- Question: Which regions sell more than the average region?
-- How it works: HAVING filters groups after they are summed (WHERE filters rows before). The subquery in brackets first calculates the average of all region totals.
SELECT r.name                   AS region,
       ROUND(SUM(s.revenue), 2)   AS revenue
FROM sales s
JOIN regions r ON r.region_id = s.region_id
WHERE s.dataset_id = :dataset_id
GROUP BY r.region_id, r.name
HAVING SUM(s.revenue) > (
         SELECT AVG(region_total)
         FROM (SELECT SUM(revenue) AS region_total
               FROM sales
               WHERE dataset_id = :dataset_id AND region_id IS NOT NULL
               GROUP BY region_id) AS totals)
ORDER BY revenue DESC;

-- 9. Category by quarter (pivot table)   [CASE, pivot]
-- Question: How does each category sell in Q1, Q2, Q3 and Q4?
-- How it works: SUM(CASE WHEN ... THEN revenue END) adds only the rows of one quarter, so one query turns quarters into columns - the SQL way of building a pivot table.
SELECT c.name AS category,
       ROUND(SUM(CASE WHEN EXTRACT(QUARTER FROM s.order_date) = 1 THEN s.revenue END), 2) AS q1,
       ROUND(SUM(CASE WHEN EXTRACT(QUARTER FROM s.order_date) = 2 THEN s.revenue END), 2) AS q2,
       ROUND(SUM(CASE WHEN EXTRACT(QUARTER FROM s.order_date) = 3 THEN s.revenue END), 2) AS q3,
       ROUND(SUM(CASE WHEN EXTRACT(QUARTER FROM s.order_date) = 4 THEN s.revenue END), 2) AS q4,
       ROUND(SUM(s.revenue), 2)                                               AS total
FROM sales s
JOIN categories c ON c.category_id = s.category_id
WHERE s.dataset_id = :dataset_id
  AND s.order_date IS NOT NULL
GROUP BY c.category_id, c.name
ORDER BY total DESC;


-- ############################ WINDOW FUNCTIONS ############################

-- 10. Month-over-month growth   [CTE (WITH), LAG, stored function]
-- Question: By what percent did revenue change compared with the previous month?
-- How it works: A CTE (WITH ... AS) first builds the monthly totals. LAG(revenue) looks at the previous row, and our own stored function fn_pct_change() turns the two numbers into a percentage.
WITH monthly AS (
  SELECT to_char(order_date, 'YYYY-MM') AS month,
         SUM(revenue)                     AS revenue
  FROM sales
  WHERE dataset_id = :dataset_id AND order_date IS NOT NULL
  GROUP BY to_char(order_date, 'YYYY-MM')
)
SELECT month,
       ROUND(revenue, 2)                                         AS revenue,
       ROUND(LAG(revenue) OVER (ORDER BY month), 2)              AS previous_month,
       fn_pct_change(revenue, LAG(revenue) OVER (ORDER BY month)) AS growth_pct
FROM monthly
ORDER BY month;

-- 11. Running total of revenue   [SUM OVER, running total]
-- Question: How much have we sold in total up to each month?
-- How it works: SUM(...) OVER (ORDER BY month) adds up all months from the start to the current one - a cumulative total without any self-join.
WITH monthly AS (
  SELECT to_char(order_date, 'YYYY-MM') AS month,
         SUM(revenue)                     AS revenue
  FROM sales
  WHERE dataset_id = :dataset_id AND order_date IS NOT NULL
  GROUP BY to_char(order_date, 'YYYY-MM')
)
SELECT month,
       ROUND(revenue, 2)                                  AS revenue,
       ROUND(SUM(revenue) OVER (ORDER BY month), 2)       AS running_total
FROM monthly
ORDER BY month;

-- 12. 3-month moving average   [AVG OVER, ROWS BETWEEN]
-- Question: What is the smoothed trend when single good or bad months are averaged out?
-- How it works: ROWS BETWEEN 2 PRECEDING AND CURRENT ROW defines a sliding window of three months. AVG over that window is the moving average.
WITH monthly AS (
  SELECT to_char(order_date, 'YYYY-MM') AS month,
         SUM(revenue)                     AS revenue
  FROM sales
  WHERE dataset_id = :dataset_id AND order_date IS NOT NULL
  GROUP BY to_char(order_date, 'YYYY-MM')
)
SELECT month,
       ROUND(revenue, 2) AS revenue,
       ROUND(AVG(revenue) OVER (ORDER BY month ROWS BETWEEN 2 PRECEDING AND CURRENT ROW), 2) AS moving_avg_3m
FROM monthly
ORDER BY month;

-- 13. Product rank inside its category   [RANK, PARTITION BY, subquery in FROM]
-- Question: Who is number 1, 2, 3 ... in every category?
-- How it works: RANK() OVER (PARTITION BY category ORDER BY revenue DESC) restarts the ranking for every category. Equal revenues get the same rank.
SELECT category, product, revenue,
       RANK() OVER (PARTITION BY category ORDER BY revenue DESC) AS rank_in_category
FROM (
  SELECT c.name AS category, p.name AS product, ROUND(SUM(s.revenue), 2) AS revenue
  FROM sales s
  JOIN products   p ON p.product_id   = s.product_id
  JOIN categories c ON c.category_id  = s.category_id
  WHERE s.dataset_id = :dataset_id
  GROUP BY c.name, p.name
) AS product_totals
ORDER BY category, rank_in_category
LIMIT 60;

-- 14. Best product in every region   [ROW_NUMBER, CTE (WITH), top-N per group]
-- Question: What is the number-one product of each region?
-- How it works: ROW_NUMBER() numbers the products inside each region from best to worst; keeping only number 1 is the classic 'top N per group' pattern.
WITH ranked AS (
  SELECT r.name AS region, p.name AS product, SUM(s.revenue) AS revenue,
         ROW_NUMBER() OVER (PARTITION BY r.region_id ORDER BY SUM(s.revenue) DESC) AS rn
  FROM sales s
  JOIN regions  r ON r.region_id  = s.region_id
  JOIN products p ON p.product_id = s.product_id
  WHERE s.dataset_id = :dataset_id
  GROUP BY r.region_id, r.name, p.product_id, p.name
)
SELECT region, product, ROUND(revenue, 2) AS revenue
FROM ranked
WHERE rn = 1
ORDER BY revenue DESC;

-- 15. Best selling day of every month   [ROW_NUMBER, CTE (WITH)]
-- Question: Which single day was the strongest in each month?
-- How it works: Daily totals are ranked inside each month with ROW_NUMBER(); rank 1 is the best day.
WITH daily AS (
  SELECT order_date, SUM(revenue) AS revenue
  FROM sales
  WHERE dataset_id = :dataset_id AND order_date IS NOT NULL
  GROUP BY order_date
),
ranked AS (
  SELECT order_date, revenue,
         ROW_NUMBER() OVER (PARTITION BY to_char(order_date, 'YYYY-MM') ORDER BY revenue DESC) AS rn
  FROM daily
)
SELECT to_char(order_date, 'YYYY-MM') AS month, order_date AS best_day, ROUND(revenue, 2) AS revenue
FROM ranked
WHERE rn = 1
ORDER BY month;

-- 16. Customer spending quartiles   [NTILE, CTE (WITH)]
-- Question: How much do the top 25% of customers spend compared with the bottom 25%?
-- How it works: NTILE(4) cuts the customers, sorted by spending, into four equal groups. Then we summarise each group.
WITH spend AS (
  SELECT cu.name AS customer, SUM(s.revenue) AS revenue
  FROM sales s
  JOIN customers cu ON cu.customer_id = s.customer_id
  WHERE s.dataset_id = :dataset_id
  GROUP BY cu.customer_id, cu.name
),
grouped AS (
  SELECT customer, revenue, NTILE(4) OVER (ORDER BY revenue DESC) AS quartile
  FROM spend
)
SELECT quartile,
       COUNT(*)                AS customers,
       ROUND(SUM(revenue), 2)  AS revenue,
       ROUND(MIN(revenue), 2)  AS lowest_spender,
       ROUND(MAX(revenue), 2)  AS highest_spender
FROM grouped
GROUP BY quartile
ORDER BY quartile;

-- 17. Pareto / ABC classes of products   [cumulative SUM OVER, CASE, Pareto / ABC]
-- Question: Which few products make 80% of the revenue?
-- How it works: A running total of revenue, divided by the grand total, shows how quickly products add up to the whole. Same rule as the dashboard: A = products making the first 80%, B = the next 15%, C = the rest.
WITH product_totals AS (
  SELECT p.name AS product, SUM(s.revenue) AS revenue
  FROM sales s
  JOIN products p ON p.product_id = s.product_id
  WHERE s.dataset_id = :dataset_id
  GROUP BY p.product_id, p.name
  HAVING SUM(s.revenue) > 0
),
cumulative AS (
  SELECT product, revenue,
         SUM(revenue) OVER (ORDER BY revenue DESC, product) AS running_revenue,
         SUM(revenue) OVER ()                               AS total_revenue
  FROM product_totals
)
SELECT product,
       ROUND(revenue, 2)                                   AS revenue,
       ROUND(100 * running_revenue / total_revenue, 1)     AS cumulative_share_pct,
       CASE WHEN 100 * (running_revenue - revenue) / total_revenue < 80 THEN 'A'
            WHEN 100 * (running_revenue - revenue) / total_revenue < 95 THEN 'B'
            ELSE 'C' END                                   AS abc_class
FROM cumulative
ORDER BY revenue DESC, product;


-- ############################ ADVANCED SQL ############################

-- 18. Year-over-year comparison   [self-join, CTE (WITH), stored function]
-- Question: How does each month compare with the same month a year earlier?
-- How it works: The monthly totals are joined with themselves (a self-join): each row finds the row of the same month in the previous year. LEFT JOIN keeps months that have no previous year.
WITH m AS (
  SELECT order_year AS yr, order_month AS mo, SUM(revenue) AS revenue
  FROM sales
  WHERE dataset_id = :dataset_id AND order_date IS NOT NULL
  GROUP BY order_year, order_month
)
SELECT cur.yr AS year, cur.mo AS month,
       ROUND(cur.revenue, 2)                        AS revenue,
       ROUND(prev.revenue, 2)                       AS same_month_last_year,
       fn_pct_change(cur.revenue, prev.revenue)     AS yoy_pct
FROM m cur
LEFT JOIN m prev ON prev.yr = cur.yr - 1 AND prev.mo = cur.mo
ORDER BY cur.yr, cur.mo;

-- 19. Yearly and quarterly totals with subtotals   [GROUP BY ROLLUP]
-- Question: Revenue per quarter, with a subtotal for each year and a grand total?
-- How it works: ROLLUP adds extra rows: a row with quarter = NULL is the subtotal of that year, and the row with year = NULL is the grand total.
SELECT order_year          AS year,
       EXTRACT(QUARTER FROM order_date) AS quarter,
       ROUND(SUM(revenue), 2) AS revenue
FROM sales
WHERE dataset_id = :dataset_id AND order_date IS NOT NULL
GROUP BY ROLLUP (order_year, EXTRACT(QUARTER FROM order_date))
ORDER BY order_year, quarter;

-- 20. One-time, occasional and loyal customers   [CASE, CTE (WITH), SUM OVER ()]
-- Question: How much revenue comes from customers who keep coming back?
-- How it works: Each customer's orders are counted, a CASE expression sorts them into three types, and the groups are summed with their share of total revenue.
WITH per_customer AS (
  SELECT customer_id, COUNT(DISTINCT order_ref) AS orders, SUM(revenue) AS revenue
  FROM sales
  WHERE dataset_id = :dataset_id AND customer_id IS NOT NULL
  GROUP BY customer_id
)
SELECT CASE WHEN orders = 1 THEN '1 one-time (1 order)'
            WHEN orders <= 4 THEN '2 occasional (2-4 orders)'
            ELSE '3 loyal (5+ orders)' END                 AS customer_type,
       COUNT(*)                                            AS customers,
       ROUND(SUM(revenue), 2)                              AS revenue,
       ROUND(100 * SUM(revenue) / NULLIF(SUM(SUM(revenue)) OVER (), 0), 1) AS revenue_share_pct
FROM per_customer
GROUP BY customer_type
ORDER BY customer_type;

-- 21. Does discounting hurt the margin?   [CASE, GROUP BY alias]
-- Question: What margin do we make at different discount levels?
-- How it works: A CASE expression sorts every sale into a discount band; GROUP BY the band then compares revenue and margin per band.
SELECT CASE WHEN discount_pct IS NULL THEN '0 unknown'
            WHEN discount_pct = 0       THEN '1 no discount'
            WHEN discount_pct <= 10     THEN '2 1-10%'
            WHEN discount_pct <= 20     THEN '3 11-20%'
            ELSE '4 over 20%' END                          AS discount_band,
       COUNT(*)                                            AS sales_rows,
       ROUND(SUM(revenue), 2)                              AS revenue,
       ROUND(100 * SUM(profit) / NULLIF(SUM(revenue), 0), 2) AS margin_pct
FROM sales
WHERE dataset_id = :dataset_id
GROUP BY discount_band
ORDER BY discount_band;

-- 22. Categories and regions in one list   [UNION ALL]
-- Question: Can I see the biggest categories and regions in a single result?
-- How it works: UNION ALL stacks the results of two SELECT statements that have the same columns. The label column says where each row came from.
SELECT 'Category' AS dimension, c.name AS name, ROUND(SUM(s.revenue), 2) AS revenue
FROM sales s JOIN categories c ON c.category_id = s.category_id
WHERE s.dataset_id = :dataset_id
GROUP BY c.category_id, c.name
UNION ALL
SELECT 'Region', r.name, ROUND(SUM(s.revenue), 2)
FROM sales s JOIN regions r ON r.region_id = s.region_id
WHERE s.dataset_id = :dataset_id
GROUP BY r.region_id, r.name
ORDER BY dimension, revenue DESC;

-- 23. Products sold in every region   [NOT EXISTS, relational division]
-- Question: Which products are available in all regions without a gap?
-- How it works: 'There is no region in which the product was not sold' - written as NOT EXISTS inside NOT EXISTS. This is the classic relational-division query.
SELECT p.name AS product
FROM products p
WHERE p.dataset_id = :dataset_id
  AND NOT EXISTS (
        SELECT 1
        FROM regions r
        WHERE r.dataset_id = :dataset_id
          AND NOT EXISTS (
                SELECT 1
                FROM sales s
                WHERE s.product_id = p.product_id
                  AND s.region_id  = r.region_id))
ORDER BY p.name;


-- ############################ VIEWS AND STORED FUNCTIONS ############################

-- 24. Using a view: top 5 products   [VIEW]
-- Question: The same top-products answer, but without writing any JOIN?
-- How it works: v_product_performance is a saved query (a view). It already contains the joins, shares and ranks, so using it feels like reading a normal table.
SELECT revenue_rank, product, revenue, units, margin_pct, revenue_share_pct
FROM v_product_performance
WHERE dataset_id = :dataset_id
  AND revenue_rank <= 5
ORDER BY revenue_rank, product;

-- 25. Using a view: most valuable customers   [VIEW]
-- Question: Who are our best customers and how long have they been buying?
-- How it works: The view v_customer_value already combines orders, revenue and first / last purchase date per customer.
SELECT customer, orders, revenue, first_order_date, last_order_date, days_active
FROM v_customer_value
WHERE dataset_id = :dataset_id
ORDER BY revenue DESC
LIMIT 10;

-- 26. Calling a stored function   [STORED FUNCTION, SELECT FROM function]
-- Question: Run a function that lives inside the database and returns rows.
-- How it works: A function that returns a table is used like a table: SELECT * FROM function(...). fn_top_products is defined in database/03_routines.sql and takes the dataset id and how many products to return.
SELECT * FROM fn_top_products(:dataset_id, 5);


-- ############################ DATA QUALITY ############################

-- 27. Missing values per column   [COUNT FILTER, IS NULL]
-- Question: How many cells are empty in the stored data?
-- How it works: COUNT(*) FILTER (WHERE product_id IS NULL) counts only the rows for which the condition is true - a PostgreSQL feature that keeps this kind of count easy to read.
SELECT COUNT(*)                  AS total_rows,
       COUNT(*) FILTER (WHERE order_ref IS NULL) AS missing_order_ref,
       COUNT(*) FILTER (WHERE order_date IS NULL) AS missing_date,
       COUNT(*) FILTER (WHERE product_id IS NULL) AS missing_product,
       COUNT(*) FILTER (WHERE category_id IS NULL) AS missing_category,
       COUNT(*) FILTER (WHERE region_id IS NULL) AS missing_region,
       COUNT(*) FILTER (WHERE customer_id IS NULL) AS missing_customer,
       COUNT(*) FILTER (WHERE profit IS NULL) AS missing_profit
FROM sales
WHERE dataset_id = :dataset_id;

-- 28. Returns (negative revenue)   [generated column, WHERE]
-- Question: Which products have returns or refunds?
-- How it works: is_return is a generated column: PostgreSQL calculates it automatically as (revenue < 0), so the query only has to test it.
SELECT p.name                  AS product,
       COUNT(*)                 AS return_rows,
       ROUND(SUM(s.revenue), 2) AS returned_value
FROM sales s
JOIN products p ON p.product_id = s.product_id
WHERE s.dataset_id = :dataset_id
  AND s.is_return
GROUP BY p.product_id, p.name
ORDER BY returned_value;
