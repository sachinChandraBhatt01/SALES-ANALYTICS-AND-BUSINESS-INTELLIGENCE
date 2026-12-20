# Database design (PostgreSQL)

Everything the application remembers lives in one PostgreSQL database, `smart_sales_db`. This page explains the design in plain language so you can present it in a report or viva.

![ER diagram](er-diagram.svg)

*(Regenerate with `python docs/make_er_diagram.py`. The same picture is shown inside the app under SQL Explorer > Database design, next to a live list of every column read from the database itself.)*

## 1. The big idea: a star schema

Sales data is analysed by adding things up (revenue per product, per region, per month). The classic data-warehouse design for this is a star schema:

- one large fact table, `sales`, with one row per sales line and the numbers (quantity, price, revenue, cost, profit, discount);
- small dimension tables around it, `products`, `categories`, `regions`, `customers`, that hold each name once.

A sales row stores `product_id = 17` instead of the text "Office Chair". The text exists once, in `products`. This saves space, prevents spelling differences and makes `GROUP BY` fast. To read the text back you `JOIN`.

Every uploaded file becomes one row in `datasets`; all dimension rows and sales rows carry that `dataset_id`. Deleting the dataset removes everything that belongs to it (`ON DELETE CASCADE`).

## 2. Tables (15)

| Group | Table | Purpose | Notes |
|---|---|---|---|
| Accounts | `users` | people who can sign in | `email` UNIQUE; password stored as a scrypt hash |
| | `sessions` | signed-in browsers | primary key is the SHA-256 of the cookie token |
| | `activity_log` | what each user did | index on (user, time) |
| | `file_access` | which user owns which temporary file | stops user A opening user B's file |
| Data | `datasets` | one analysed file | JSONB columns: column mapping, cleaning report, data-quality score |
| | `categories`, `products`, `regions`, `customers` | dimensions | UNIQUE (dataset_id, name); PostgreSQL text is case- and accent-sensitive, so "Café" and "Cafe" stay different |
| | `sales` | fact table | 3 generated columns: `is_return`, `order_year`, `order_month` |
| Saved work | `analysis_runs` | a saved analysis: KPI snapshot + filters | `run_type` = initial or saved_view |
| | `run_insights` | headlines, insights, recommendations of a run | 1 run : many insights |
| | `reports`, `report_files` | PDF / Excel reports | metadata and the file (BYTEA) are separate tables so lists never read big files |
| Audit | `deleted_datasets_log` | what was deleted and when | written by a trigger, deliberately has no foreign keys |

### Normalization (what to say in the viva)
- 1NF: every column holds one value; repeating groups are separate tables (`run_insights` instead of "insight1, insight2, ...").
- 2NF / 3NF: product, category, region and customer names depend only on their own key and live in their own tables, not repeated in every sale. Run KPIs depend on the run, not on the dataset.
- Deliberate exceptions: (1) `sales.category_id` is stored on the sale and not on `products`, because an uploaded file does not guarantee that a product always has the same category; this keeps stored data identical to analysed data. (2) JSON columns hold flexible, rarely queried structures (the column mapping and cleaning steps). (3) `datasets.run_count` is a counter kept correct by triggers, to avoid counting on every page load.

### Keys and integrity
- Primary keys everywhere; UUIDs for users, auto-increment numbers elsewhere.
- Foreign keys: `ON DELETE CASCADE` from datasets to everything that belongs to them; `ON DELETE SET NULL` from sales to the dimensions (so removing one dimension row can never delete sales).
- `UNIQUE` on `users.email` (also stops two sign-ups at the same instant), on `(dataset_id, name)` in each dimension.
- `CHECK (rows_analyzed <= rows_uploaded)`, `NOT NULL` on `sales.revenue`, `CHECK (... IN (...))` lists for `source_type`, `run_type`, `file_type`, `kind`.
- Money is `NUMERIC(18,4)`, never FLOAT (no rounding surprises). All times are stored in UTC.

## 3. Views (9)
A view is a saved SELECT that behaves like a read-only table.

| View | Gives you |
|---|---|
| `v_sales_detail` | sales with readable names (the everything-joined view) |
| `v_dataset_live_kpis` | revenue, orders, average order, profit, margin, customers, products, dates, calculated live by PostgreSQL; used by Verify with SQL |
| `v_monthly_sales` | revenue, profit, orders per month |
| `v_product_performance`, `v_category_performance`, `v_region_performance` | revenue, margin, share of total (`SUM() OVER`) and rank (`RANK() OVER`) |
| `v_customer_value` | orders, revenue, first and last order, days active per customer |
| `v_dataset_library` | one row per dataset with the KPIs of its first analysis (My Library list) |
| `v_user_library` | the five totals at the top of My Library |

## 4. Stored routines (5)
| Routine | What it does | Used by |
|---|---|---|
| `fn_pct_change(new, old)` | percentage change, NULL when old is 0 | the growth queries |
| `fn_top_products(dataset, n)` | the n best products | SQL Explorer |
| `fn_monthly_growth(dataset)` | revenue per month with change vs previous month (`LAG`) | SQL Explorer / viva demo |
| `fn_compare_periods(dataset, from1, to1, from2, to2)` | revenue of two periods and the difference | viva demo |
| `fn_delete_dataset(user, dataset)` | checks the owner, then deletes (raises error code P0002 "Dataset not found" otherwise) | the Delete button |

## 5. Triggers (5)
| Trigger | When | Effect |
|---|---|---|
| `trg_users_before_insert` | before a user is inserted | email trimmed and lower-cased |
| `trg_datasets_before_insert` | before a dataset is inserted | empty name becomes the file name |
| `trg_runs_after_insert` / `trg_runs_after_delete` | after a saved analysis is added / removed | `datasets.run_count` +1 / -1 |
| `trg_datasets_after_delete` | after a dataset is deleted | a row is written to `deleted_datasets_log` |

No trigger is placed on `sales`: a trigger runs once per row and a file can have hundreds of thousands of rows (100,000 rows are stored in about 2.5 seconds without one).

## 6. How the application uses the database
- Saving (`analytics/db.py`, `persist_analysis`): one transaction inserts the dataset, the distinct dimension names (then reads back their ids), the sales rows in batches of 5,000, the first analysis run and its insights. Any error rolls everything back; there are never half-saved datasets (tested).
- Re-opening (`load_dataset`): one JOIN query rebuilds the cleaned table in the original order; the same analysis code runs again. Tests prove the result is identical for all sample files.
- All SQL uses parameters (`?` / `%s`). User text never becomes part of a SQL string.
- Isolation: each query on datasets, runs or reports includes the signed-in user's id; another user's item answers "not found".

## 7. Run the queries yourself
```
npm run db:setup
npm run db:seed
```
Then in psql (`psql -U postgres -d smart_sales_db`) or the pgAdmin Query Tool:
```sql
SELECT dataset_id, name FROM datasets;            -- note the number, e.g. 1
\set dataset_id 1                                 -- psql only
\i database/analysis_queries.sql                  -- or paste any single query (in pgAdmin replace :dataset_id with 1)
SELECT * FROM fn_top_products(1, 5);
SELECT * FROM v_product_performance WHERE dataset_id = 1 AND revenue_rank <= 5;
SELECT fn_pct_change(120, 100);                   -- 20.00
```
`database/analysis_queries.sql` contains all 28 queries from the SQL Explorer with comments.

## 8. Viva questions you can now answer
- Why PostgreSQL and not the JSON files of version 4? Concurrent users, unique emails enforced by the database, transactions, relationships, SQL analysis, and data that survives restarts.
- What is a star schema? Why use it? See section 1; analysis queries are mostly "add up the facts, grouped by a dimension".
- Why NUMERIC and not FLOAT for money? FLOAT stores binary approximations (0.1 + 0.2 is not exactly 0.3).
- What happens if the server crashes while saving 100,000 rows? The transaction is never committed, so PostgreSQL discards it; no partial dataset exists.
- What is the difference between WHERE and HAVING? WHERE filters rows before grouping, HAVING filters groups after (see query "Regions above the average region").
- What does ON DELETE CASCADE do? Deleting a dataset automatically deletes its sales, dimension rows, runs and reports. The trigger still logs the dataset first.
- Which indexes did you add and why? `(dataset_id, order_date)` on sales for per-dataset and per-period queries; one index per foreign key for fast joins; `(user_id, ...)` on lists shown per user; UNIQUE keys double as indexes.
- How do you prevent SQL injection? Parameterised queries everywhere; the SQL Explorer only runs queries taken from a server-side catalog by id, inside a READ ONLY transaction.
- How do you know the numbers in the database are right? "Verify with SQL" recalculates 7 headline numbers in PostgreSQL and compares them with Python's; the automated tests do the same for every sample file.
- Why no free-form SQL box? This app's database user sees all rows (no row-level security is configured), so a typed query could read other users' rows. Fixed, parameterised queries are safe and still teach SQL.
- What would you do for millions of rows? Partition `sales` by `dataset_id` or date, pre-aggregate monthly tables, add a read replica; the schema already separates facts from dimensions.
