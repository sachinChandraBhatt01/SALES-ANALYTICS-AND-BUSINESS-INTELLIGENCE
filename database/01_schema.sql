--  SALES ANALYTICS AND BUSINESS INTELLIGENCE  -  DATABASE SCHEMA  (PostgreSQL 12 or newer)
--  File 1 of 4:  tables, keys, indexes, constraints
--
--  HOW TO RUN (pick one):
--    1. npm run db:setup                  (recommended: creates the database and runs all 4 files for you)
--    2. psql:     createdb -U postgres smart_sales_db
--                 psql -U postgres -d smart_sales_db -f database/01_schema.sql      (then 02, 03, 04 the same way)
--    3. pgAdmin:  create the database smart_sales_db, open it, open this file in the Query Tool, press Run (then 02, 03, 04)
--
--  DESIGN IN one PICTURE (full diagram: docs/DATABASE.md and docs/er-diagram.svg)
--
--     users --1:N--> datasets --1:N--> sales <--N:1-- products / categories / regions / customers
--        |               |
--        |               +--1:N--> analysis_runs --1:N--> run_insights
--        |               +--1:N--> reports --1:1--> report_files
--        +--1:N--> sessions, activity_log, file_access
--
--  The sales part is a STAR SCHEMA (data-warehouse style): one big fact table (sales)
--  surrounded by small dimension tables (products, categories, regions, customers).
--  Every table is in Third Normal Form except where a comment explains why not.
--
--  PostgreSQL notes for readers who know MySQL:
--    SERIAL / BIGSERIAL  = auto-numbered id column (like AUTO_INCREMENT)
--    TIMESTAMPTZ         = date + time with time zone (stored in UTC)
--    JSONB               = JSON column that PostgreSQL can search and index
--    BYTEA               = binary data (like BLOB)
--    BOOLEAN             = true / false (there is no TINYINT(1))
--    A text column is already case-sensitive, so 'Cafe' and 'Café' and 'cafe' stay different.

--  1. ACCOUNTS
CREATE TABLE IF NOT EXISTS users (
  user_id        UUID         PRIMARY KEY,
  full_name      VARCHAR(60)  NOT NULL,
  email          VARCHAR(120) NOT NULL,
  password_hash  VARCHAR(255) NOT NULL,
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  last_login_at  TIMESTAMPTZ  NULL,
  CONSTRAINT uq_users_email UNIQUE (email)
);

CREATE TABLE IF NOT EXISTS sessions (
  session_hash   CHAR(64)     PRIMARY KEY,
  user_id        UUID         NOT NULL,
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  last_seen_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  remember_me    BOOLEAN      NOT NULL DEFAULT FALSE,
  ip_address     VARCHAR(64)  NOT NULL DEFAULT '',
  device         VARCHAR(80)  NOT NULL DEFAULT '',
  CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users (user_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_sessions_user ON sessions (user_id);

CREATE TABLE IF NOT EXISTS activity_log (
  log_id         BIGSERIAL    PRIMARY KEY,
  user_id        UUID         NOT NULL,
  action_type    VARCHAR(40)  NOT NULL,
  detail         VARCHAR(200) NOT NULL DEFAULT '',
  ip_address     VARCHAR(64)  NOT NULL DEFAULT '',
  device         VARCHAR(80)  NOT NULL DEFAULT '',
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_activity_user FOREIGN KEY (user_id) REFERENCES users (user_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_activity_user_time ON activity_log (user_id, created_at);

CREATE TABLE IF NOT EXISTS file_access (
  file_name      VARCHAR(80)  PRIMARY KEY,
  user_id        UUID         NOT NULL,
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_file_access_user FOREIGN KEY (user_id) REFERENCES users (user_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_file_access_user ON file_access (user_id);
CREATE INDEX IF NOT EXISTS ix_file_access_time ON file_access (created_at);

--  2. DATASETS (one row per analysed file) and the STAR SCHEMA that holds its data
CREATE TABLE IF NOT EXISTS datasets (
  dataset_id        SERIAL       PRIMARY KEY,
  user_id           UUID         NOT NULL,
  name              VARCHAR(150) NOT NULL,
  source_type       VARCHAR(10)  NOT NULL DEFAULT 'upload',
  original_filename VARCHAR(255) NOT NULL,
  rows_uploaded     INTEGER      NOT NULL,
  rows_analyzed     INTEGER      NOT NULL,
  date_from         DATE         NULL,
  date_to           DATE         NULL,
  column_mapping    JSONB        NOT NULL,
  quality_report    JSONB        NOT NULL,
  data_quality      JSONB        NULL,
  run_count         INTEGER      NOT NULL DEFAULT 0,
  created_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  last_opened_at    TIMESTAMPTZ  NULL,
  CONSTRAINT fk_datasets_user FOREIGN KEY (user_id) REFERENCES users (user_id) ON DELETE CASCADE,
  CONSTRAINT ck_datasets_source CHECK (source_type IN ('upload', 'sample')),
  CONSTRAINT ck_datasets_rows CHECK (rows_uploaded >= 0 AND rows_analyzed >= 0 AND rows_analyzed <= rows_uploaded)
);
CREATE INDEX IF NOT EXISTS ix_datasets_user_created ON datasets (user_id, created_at);

-- Dimension tables.
CREATE TABLE IF NOT EXISTS categories (
  category_id  SERIAL        PRIMARY KEY,
  dataset_id   INTEGER       NOT NULL,
  name         VARCHAR(255)  NOT NULL,
  CONSTRAINT uq_categories UNIQUE (dataset_id, name),
  CONSTRAINT fk_categories_dataset FOREIGN KEY (dataset_id) REFERENCES datasets (dataset_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS products (
  product_id   SERIAL        PRIMARY KEY,
  dataset_id   INTEGER       NOT NULL,
  name         VARCHAR(255)  NOT NULL,
  CONSTRAINT uq_products UNIQUE (dataset_id, name),
  CONSTRAINT fk_products_dataset FOREIGN KEY (dataset_id) REFERENCES datasets (dataset_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS regions (
  region_id    SERIAL        PRIMARY KEY,
  dataset_id   INTEGER       NOT NULL,
  name         VARCHAR(255)  NOT NULL,
  CONSTRAINT uq_regions UNIQUE (dataset_id, name),
  CONSTRAINT fk_regions_dataset FOREIGN KEY (dataset_id) REFERENCES datasets (dataset_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS customers (
  customer_id  SERIAL        PRIMARY KEY,
  dataset_id   INTEGER       NOT NULL,
  name         VARCHAR(255)  NOT NULL,
  CONSTRAINT uq_customers UNIQUE (dataset_id, name),
  CONSTRAINT fk_customers_dataset FOREIGN KEY (dataset_id) REFERENCES datasets (dataset_id) ON DELETE CASCADE
);

-- The FACT table: one row per cleaned sales line. A column the file did not have stays NULL.
-- (category_id is stored here, not on products, because uploaded files do not guarantee that a
--  product always has the same category - this keeps the stored data identical to the analysed data.)
CREATE TABLE IF NOT EXISTS sales (
  sale_id       BIGSERIAL      PRIMARY KEY,
  dataset_id    INTEGER        NOT NULL,
  order_ref     VARCHAR(255)   NULL,
  order_date    DATE           NULL,
  product_id    INTEGER        NULL,
  category_id   INTEGER        NULL,
  region_id     INTEGER        NULL,
  customer_id   INTEGER        NULL,
  quantity      NUMERIC(18,4)  NULL,
  unit_price    NUMERIC(18,4)  NULL,
  revenue       NUMERIC(18,4)  NOT NULL,
  cost          NUMERIC(18,4)  NULL,
  profit        NUMERIC(18,4)  NULL,
  discount_pct  NUMERIC(9,4)   NULL,
  -- three GENERATED columns: PostgreSQL calculates them itself, the application never writes them
  is_return     BOOLEAN   GENERATED ALWAYS AS (revenue < 0) STORED,
  order_year    SMALLINT  GENERATED ALWAYS AS (EXTRACT(YEAR  FROM order_date)::SMALLINT) STORED,
  order_month   SMALLINT  GENERATED ALWAYS AS (EXTRACT(MONTH FROM order_date)::SMALLINT) STORED,
  CONSTRAINT fk_sales_dataset  FOREIGN KEY (dataset_id)  REFERENCES datasets   (dataset_id)  ON DELETE CASCADE,
  CONSTRAINT fk_sales_product  FOREIGN KEY (product_id)  REFERENCES products   (product_id)  ON DELETE SET NULL,
  CONSTRAINT fk_sales_category FOREIGN KEY (category_id) REFERENCES categories (category_id) ON DELETE SET NULL,
  CONSTRAINT fk_sales_region   FOREIGN KEY (region_id)   REFERENCES regions    (region_id)   ON DELETE SET NULL,
  CONSTRAINT fk_sales_customer FOREIGN KEY (customer_id) REFERENCES customers  (customer_id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS ix_sales_dataset_date ON sales (dataset_id, order_date);
CREATE INDEX IF NOT EXISTS ix_sales_product      ON sales (product_id);
CREATE INDEX IF NOT EXISTS ix_sales_category     ON sales (category_id);
CREATE INDEX IF NOT EXISTS ix_sales_region       ON sales (region_id);
CREATE INDEX IF NOT EXISTS ix_sales_customer     ON sales (customer_id);

--  3. SAVED ANALYSES, INSIGHTS, REPORTS
CREATE TABLE IF NOT EXISTS analysis_runs (
  run_id             SERIAL        PRIMARY KEY,
  dataset_id         INTEGER       NOT NULL,
  user_id            UUID          NOT NULL,
  title              VARCHAR(150)  NOT NULL,
  notes              VARCHAR(1000) NOT NULL DEFAULT '',
  run_type           VARCHAR(12)   NOT NULL DEFAULT 'initial',
  filters            JSONB         NOT NULL,
  rows_in_view       INTEGER       NOT NULL,
  total_revenue      NUMERIC(18,2) NULL,
  total_orders       INTEGER       NULL,
  avg_order_value    NUMERIC(18,2) NULL,
  total_profit       NUMERIC(18,2) NULL,
  profit_margin_pct  NUMERIC(7,2)  NULL,
  unique_customers   INTEGER       NULL,
  unique_products    INTEGER       NULL,
  health_score       NUMERIC(5,1)  NULL,
  created_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_runs_dataset FOREIGN KEY (dataset_id) REFERENCES datasets (dataset_id) ON DELETE CASCADE,
  CONSTRAINT fk_runs_user    FOREIGN KEY (user_id)    REFERENCES users    (user_id)    ON DELETE CASCADE,
  CONSTRAINT ck_runs_type CHECK (run_type IN ('initial', 'saved_view'))
);
CREATE INDEX IF NOT EXISTS ix_runs_dataset ON analysis_runs (dataset_id, created_at);
CREATE INDEX IF NOT EXISTS ix_runs_user    ON analysis_runs (user_id, created_at);

CREATE TABLE IF NOT EXISTS run_insights (
  insight_id  BIGSERIAL    PRIMARY KEY,
  run_id      INTEGER      NOT NULL,
  kind        VARCHAR(20)  NOT NULL,
  position    SMALLINT     NOT NULL DEFAULT 0,
  body        TEXT         NOT NULL,
  CONSTRAINT fk_insights_run FOREIGN KEY (run_id) REFERENCES analysis_runs (run_id) ON DELETE CASCADE,
  CONSTRAINT ck_insights_kind CHECK (kind IN ('headline', 'insight', 'recommendation'))
);
CREATE INDEX IF NOT EXISTS ix_insights_run ON run_insights (run_id, kind, position);

-- Report metadata and report content are separate tables so that listing reports never reads the big files.
CREATE TABLE IF NOT EXISTS reports (
  report_id    SERIAL        PRIMARY KEY,
  dataset_id   INTEGER       NOT NULL,
  user_id      UUID          NOT NULL,
  file_type    VARCHAR(4)    NOT NULL,
  file_name    VARCHAR(150)  NOT NULL,
  file_size    INTEGER       NOT NULL,
  filters_text VARCHAR(500)  NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_reports_dataset FOREIGN KEY (dataset_id) REFERENCES datasets (dataset_id) ON DELETE CASCADE,
  CONSTRAINT fk_reports_user    FOREIGN KEY (user_id)    REFERENCES users    (user_id)    ON DELETE CASCADE,
  CONSTRAINT ck_reports_type CHECK (file_type IN ('pdf', 'xlsx'))
);
CREATE INDEX IF NOT EXISTS ix_reports_dataset ON reports (dataset_id, created_at);
CREATE INDEX IF NOT EXISTS ix_reports_user    ON reports (user_id);

CREATE TABLE IF NOT EXISTS report_files (
  report_id  INTEGER  PRIMARY KEY,
  content    BYTEA    NOT NULL,
  CONSTRAINT fk_report_files_report FOREIGN KEY (report_id) REFERENCES reports (report_id) ON DELETE CASCADE
);

-- Written by a trigger when a dataset is deleted. No foreign keys on purpose: an audit trail must outlive the rows it describes.
CREATE TABLE IF NOT EXISTS deleted_datasets_log (
  log_id        BIGSERIAL     PRIMARY KEY,
  dataset_id    INTEGER       NOT NULL,
  user_id       UUID          NOT NULL,
  name          VARCHAR(150)  NOT NULL,
  rows_analyzed INTEGER       NOT NULL,
  deleted_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ix_deleted_user ON deleted_datasets_log (user_id, deleted_at);

--  4. DOCUMENTATION INSIDE THE DATABASE
--     PostgreSQL keeps comments with COMMENT ON. The SQL Explorer page in the app reads them back.
COMMENT ON TABLE users                IS 'People who can sign in';
COMMENT ON TABLE sessions             IS 'Signed-in browsers';
COMMENT ON TABLE activity_log         IS 'What each user did (shown in the app under Activity log)';
COMMENT ON TABLE file_access          IS 'Which user owns which temporary file (so nobody can open another user''s file)';
COMMENT ON TABLE datasets             IS 'One analysed file. Deleting it removes every sale, run and report that belongs to it';
COMMENT ON TABLE categories           IS 'Dimension: product categories of a dataset';
COMMENT ON TABLE products             IS 'Dimension: products of a dataset';
COMMENT ON TABLE regions              IS 'Dimension: regions / states / cities of a dataset';
COMMENT ON TABLE customers            IS 'Dimension: customers of a dataset';
COMMENT ON TABLE sales                IS 'FACT table: every cleaned sales row of every dataset';
COMMENT ON TABLE analysis_runs        IS 'A saved analysis: a KPI snapshot of a dataset, optionally with filters';
COMMENT ON TABLE run_insights         IS 'Plain-English findings and recommendations produced by an analysis';
COMMENT ON TABLE reports              IS 'PDF / Excel reports the user created (metadata only)';
COMMENT ON TABLE report_files         IS 'The binary content of each report (1:1 with reports)';
COMMENT ON TABLE deleted_datasets_log IS 'Audit trail of deleted datasets (filled by trigger trg_datasets_after_delete)';

COMMENT ON COLUMN users.user_id              IS 'UUID created by the application';
COMMENT ON COLUMN users.email                IS 'always stored in lower case (see trigger trg_users_before_insert)';
COMMENT ON COLUMN users.password_hash        IS 'scrypt hash with random salt; the plain password is never stored';
COMMENT ON COLUMN sessions.session_hash      IS 'SHA-256 of the cookie token (the token itself is never stored)';
COMMENT ON COLUMN sessions.remember_me       IS 'true = "keep me signed in" (30 days instead of 12 hours idle)';
COMMENT ON COLUMN activity_log.action_type   IS 'login, upload, analyze, export_pdf, ...';
COMMENT ON COLUMN file_access.file_name      IS 'temporary upload / report file name in the work folder';
COMMENT ON COLUMN datasets.rows_uploaded     IS 'rows in the file before cleaning';
COMMENT ON COLUMN datasets.rows_analyzed     IS 'rows kept after cleaning = rows stored in sales';
COMMENT ON COLUMN datasets.column_mapping    IS 'which file column was used for revenue, date, product ...';
COMMENT ON COLUMN datasets.quality_report    IS 'cleaning steps and missing-value counts';
COMMENT ON COLUMN datasets.data_quality      IS 'data-quality score before / after cleaning';
COMMENT ON COLUMN datasets.run_count         IS 'kept up to date by triggers on analysis_runs';
COMMENT ON COLUMN customers.name             IS 'customer ID or name as it appears in the file';
COMMENT ON COLUMN sales.order_ref            IS 'order / invoice number';
COMMENT ON COLUMN sales.discount_pct         IS 'discount in percent (10 = 10%)';
COMMENT ON COLUMN sales.is_return            IS 'computed by PostgreSQL: true when revenue is negative';
COMMENT ON COLUMN sales.order_year           IS 'computed by PostgreSQL from order_date';
COMMENT ON COLUMN sales.order_month          IS 'computed by PostgreSQL from order_date';
COMMENT ON COLUMN analysis_runs.run_type     IS 'initial = created automatically by "Analyze"; saved_view = "Save this view" with filters';
COMMENT ON COLUMN analysis_runs.filters      IS 'dashboard filters used for this analysis (empty object = whole file)';
COMMENT ON COLUMN analysis_runs.health_score IS 'business health score 0-100';
COMMENT ON COLUMN run_insights.position      IS 'order inside its kind';
COMMENT ON COLUMN reports.file_name          IS 'name used when the file is downloaded';
COMMENT ON COLUMN reports.file_size          IS 'bytes';
COMMENT ON COLUMN reports.filters_text       IS 'which filters were active when it was created';
COMMENT ON COLUMN report_files.content       IS 'the file itself (the app stores files up to 15 MB)';
